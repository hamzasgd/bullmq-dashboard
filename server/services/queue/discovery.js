// Queue discovery (SCAN for <prefix>:*:meta) and pipelined per-queue counts.
import connectionManager from '../ConnectionManager.js';
import db from '../../config/database.js';
import {
    queueKey, resolvePrefix, escapeGlob, escapeRegExp, parseLibraryVersion, MIN_SUPPORTED_MAJOR,
} from './keys.js';

// SCAN tuning. On a keyspace with hundreds of thousands of job keys a COUNT of
// 100 means thousands of round trips to a remote Redis, which is what made the
// dashboard appear to hang. Over an SSH tunnel each trip costs ~0.5s of pure
// latency, so 5000 still meant ~46 trips (~22s) on a ~230k-key keyspace.
// 20000 cuts that to ~12; each call still only walks 20k keys of the hash
// table (a few ms of Redis time), so it doesn't block other clients.
const SCAN_COUNT = 20000;
const SCAN_MAX_ITERATIONS = 20000;

// The queue list barely changes, so cache it and de-duplicate the concurrent
// requests the UI fires when a page mounts. The TTL is deliberately longer than
// the metrics sampler's 60s interval: the sampler refreshes the list every
// minute, which keeps this cache permanently warm so interactive requests never
// pay for a keyspace scan. Use ?refresh=true to pick up a brand-new queue sooner.
const QUEUE_LIST_TTL_MS = 90000;

// The last scan result is also saved in SQLite, so a restart (or a nodemon
// reload in development) shows the queues immediately and rescans in the
// background instead of making the first page wait for a full keyspace scan.
// Keyed by prefix too: a list scanned under another prefix is never served.
const loadSavedList = (connectionId, prefix) => {
    try {
        const row = db.prepare(
            'SELECT names, scanned_at FROM queue_list_cache WHERE connection_id = ? AND key_prefix = ?'
        ).get(connectionId, prefix);
        if (!row) return null;
        const names = JSON.parse(row.names);
        return Array.isArray(names) ? { at: row.scanned_at, names } : null;
    } catch {
        return null;
    }
};

const saveList = (connectionId, prefix, names, at) => {
    try {
        db.prepare(`
            INSERT INTO queue_list_cache (connection_id, key_prefix, names, scanned_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT (connection_id) DO UPDATE SET
                key_prefix = excluded.key_prefix, names = excluded.names, scanned_at = excluded.scanned_at
        `).run(connectionId, prefix, JSON.stringify(names), at);
    } catch (error) {
        // A connection deleted mid-scan (FK) or a read-only DB: the in-memory
        // cache still works, so never fail the request over this.
        console.warn(`[QueueManager] Could not save queue list for connection ${connectionId}: ${error.message}`);
    }
};

// The BullMQ version that last initialised a queue (meta.version) and whether
// this dashboard reads its key layout. `supported: null` = unknown (no
// version recorded), which the UI shows as a hint, not an error.
function versionInfo(entry) {
    const raw = entry && !entry[0] && typeof entry[1] === 'string' ? entry[1] : null;
    const parsed = parseLibraryVersion(raw);
    if (!parsed) return { version: null, supported: null };
    const supported = parsed.library === 'bullmq'
        && (parsed.major === null || parsed.major >= MIN_SUPPORTED_MAJOR);
    return { version: parsed.raw, supported };
}

export const discoveryMethods = {
    // force: skip the cache and wait for a fresh scan (the metrics sampler,
    // ?refresh=true). Without it, any known list is answered immediately and a
    // stale one is refreshed in the background.
    async listQueues(connectionId, config, { force = false } = {}) {
        const cacheKey = String(connectionId);
        const prefix = resolvePrefix(config);
        let cached = this.queueListCache.get(cacheKey);

        // Cold start: fall back to the list saved by the last run.
        if (!cached) {
            cached = loadSavedList(connectionId, prefix);
            if (cached) this.queueListCache.set(cacheKey, cached);
        }

        if (!force && cached && Date.now() - cached.at < QUEUE_LIST_TTL_MS) {
            return cached.names;
        }

        // A scan already running is as fresh as a new one, so join it even
        // when forced. Starting a second one doubled the load on a slow link:
        // the startup sampler and the first page each ran a full 22s scan.
        const inflight = this.queueListInflight.get(cacheKey);
        if (inflight) return force || !cached ? inflight : cached.names;

        const promise = this.scanQueues(connectionId, config)
            .then((names) => {
                const at = Date.now();
                this.queueListCache.set(cacheKey, { at, names });
                this.queueListInflight.delete(cacheKey);
                saveList(connectionId, prefix, names, at);
                return names;
            })
            .catch((error) => {
                this.queueListInflight.delete(cacheKey);
                if (cached) return cached.names; // serve stale rather than nothing
                throw error;
            });

        this.queueListInflight.set(cacheKey, promise);

        // Stale-while-revalidate: a list we already have beats making the
        // page wait for a full keyspace scan. The scan above updates the cache.
        if (!force && cached) {
            promise.catch(() => {});
            return cached.names;
        }
        return promise;
    },

    async scanQueues(connectionId, config) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const metaPattern = `${escapeGlob(prefix)}:*:meta`;
        const metaKeyRe = new RegExp(`^${escapeRegExp(prefix)}:(.+):meta$`);
        const queueNames = new Set();
        const startedAt = Date.now();
        let cursor = '0';
        let iterations = 0;

        // SCAN (never KEYS) so Redis is not blocked, but with a large COUNT so a
        // keyspace of 100k+ job keys costs tens of round trips, not thousands.
        do {
            const [nextCursor, keys] = await redis.scan(
                cursor,
                'MATCH',
                metaPattern,
                'COUNT',
                SCAN_COUNT
            );
            cursor = nextCursor;
            iterations += 1;

            for (const key of keys) {
                // Key format: <prefix>:<queueName>:meta (queue name may contain colons).
                const match = key.match(metaKeyRe);
                if (match) {
                    queueNames.add(match[1]);
                }
            }

            if (iterations >= SCAN_MAX_ITERATIONS) {
                console.warn(
                    `[QueueManager] Queue scan for connection ${connectionId} hit the iteration cap; results may be partial.`
                );
                break;
            }
        } while (cursor !== '0');

        const elapsed = Date.now() - startedAt;
        if (elapsed > 2000) {
            console.warn(
                `[QueueManager] Queue discovery for connection ${connectionId} took ${elapsed}ms ` +
                `(${iterations} SCAN calls, ${queueNames.size} queues).`
            );
        }

        return [...queueNames];
    },

    // Counts for many queues in a single pipeline. Avoids the previous behaviour
    // of opening one BullMQ Queue (and one Redis/TLS connection) per queue.
    async getQueueCountsBulk(connectionId, config, queueNames) {
        const redis = await connectionManager.getConnection(connectionId, config);
        if (queueNames.length === 0) return {};

        const prefix = resolvePrefix(config);
        const key = (name, suffix) => queueKey(name, suffix, prefix);
        const pipeline = redis.pipeline();
        for (const name of queueNames) {
            pipeline.llen(key(name, 'wait'));
            pipeline.llen(key(name, 'paused'));
            pipeline.llen(key(name, 'active'));
            pipeline.zcard(key(name, 'completed'));
            pipeline.zcard(key(name, 'failed'));
            pipeline.zcard(key(name, 'delayed'));
            pipeline.zcard(key(name, 'prioritized'));
            pipeline.hexists(key(name, 'meta'), 'paused');
            pipeline.hget(key(name, 'meta'), 'version');
        }

        const results = await pipeline.exec();
        const fieldsPerQueue = 9;
        const counts = {};

        queueNames.forEach((name, index) => {
            const slice = results.slice(index * fieldsPerQueue, (index + 1) * fieldsPerQueue);
            const value = (i) => {
                const entry = slice[i];
                if (!entry || entry[0]) return 0;
                return Number(entry[1]) || 0;
            };

            counts[name] = {
                // BullMQ reports paused jobs as part of "waiting".
                waiting: value(0) + value(1),
                active: value(2),
                completed: value(3),
                failed: value(4),
                delayed: value(5),
                prioritized: value(6),
                paused: value(7) === 1,
                ...versionInfo(slice[8]),
            };
        });

        return counts;
    },

    async getQueueCounts(connectionId, queueName, config) {
        try {
            const counts = await this.getQueueCountsBulk(connectionId, config, [queueName]);
            return counts[queueName];
        } catch (error) {
            console.error(`Error getting queue counts for ${queueName}:`, error);
            throw error;
        }
    },
};
