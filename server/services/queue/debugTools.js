// Queue-level debugging: why jobs aren't moving (stalls, locks, pause,
// concurrency and rate limits), job schedulers, deduplication keys, failure
// trends and payload search. Reads are bounded by entries and time so they
// stay safe on large or remote queues. Analysis is in debugAnalysis.js.
import connectionManager from '../ConnectionManager.js';
import { queueKey, resolvePrefix, escapeGlob } from './keys.js';
import {
    classifyActiveJob, classifyScheduler, classifyDedupKey, countDroppedAdds,
    bucketFailures, matchesFilter, schedulerJobId, parseScheduler, blockedFinding,
} from './debugAnalysis.js';

const MAX_ACTIVE_CHECK = 500;
const RECENT_EVENTS = 5000;
const MAX_DEDUP_KEYS = 1000;
const DEDUP_SCAN_BUDGET_MS = 10000;
const DEDUP_CACHE_MS = 60000;
const MAX_DEDUP_SCAN_KEYS = 50000;
const MAX_TREND_FAILURES = 5000;
const SEARCH_BATCH = 500;
const SEARCH_BUDGET_MS = 10000;

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

// Newest `count` events of the queue's stream, oldest first.
async function recentEvents(redis, prefix, queueName, count = RECENT_EVENTS) {
    const entries = await redis.xrevrange(queueKey(queueName, 'events', prefix), '+', '-', 'COUNT', count);
    const events = [];
    for (const [id, flat] of entries.reverse()) {
        const fields = {};
        for (let i = 0; i + 1 < flat.length; i += 2) fields[flat[i]] = flat[i + 1];
        const { event, ...rest } = fields;
        if (event) events.push({ streamId: id, at: parseInt(id, 10), event, fields: rest });
    }
    return events;
}

function httpError(status, message) {
    return Object.assign(new Error(message), { status });
}

export const debugToolMethods = {
    // Everything that decides whether waiting jobs get picked up, plus active
    // jobs that have lost their lock.
    async getQueueHealth(connectionId, queueName, config) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const k = (suffix) => queueKey(queueName, suffix, prefix);
        const now = Date.now();

        const res = await redis.pipeline()
            .hmget(k('meta'), 'paused', 'concurrency', 'max', 'duration', 'version', 'opts.maxLenEvents')
            .get(k('limiter'))
            .pttl(k('limiter'))
            .scard(k('stalled'))
            .get(k('stalled-check'))
            .pttl(k('stalled-check'))
            .llen(k('active'))
            .lrange(k('active'), 0, MAX_ACTIVE_CHECK - 1)
            .llen(k('wait'))
            .llen(k('paused'))
            .zcard(k('prioritized'))
            .zcard(k('delayed'))
            .zrange(k('delayed'), 0, 0, 'WITHSCORES')
            .exec();
        const val = (i) => res[i]?.[1];
        const [paused, concurrency, max, duration, version, maxLenEvents] = val(0) || [];
        const activeIds = val(7) || [];

        // Lock and attempt state of each active job.
        let activeJobs = [];
        if (activeIds.length > 0) {
            const p = redis.pipeline();
            for (const id of activeIds) {
                p.pttl(k(`${id}:lock`));
                p.hmget(k(id), 'name', 'processedOn', 'stc');
            }
            const rows = await p.exec();
            activeJobs = activeIds.map((id, i) => {
                const [name, processedOn, stc] = rows[i * 2 + 1]?.[1] || [];
                return classifyActiveJob({
                    id, name, now,
                    lockTtl: Number(rows[i * 2]?.[1]),
                    processedOn: num(processedOn),
                    stalledCounter: num(stc),
                });
            });
        }

        const events = await recentEvents(redis, prefix, queueName);
        const stalledEvents = events.filter((e) => e.event === 'stalled');
        const stalledByJob = new Map();
        for (const e of stalledEvents) {
            const id = e.fields.jobId;
            stalledByJob.set(id, (stalledByJob.get(id) || 0) + 1);
        }

        const workers = await this.getWorkers(connectionId, config);
        const queueWorkers = workers.supported ? (workers.byQueue?.[queueName]?.workers || []) : null;

        const limiterCount = num(val(1)) || 0;
        const limiterTtl = Number(val(2));
        const rateMax = num(max);
        const waiting = (num(val(8)) || 0) + (num(val(9)) || 0) + (num(val(10)) || 0);
        const activeCount = num(val(6)) || 0;
        const delayedHead = val(12) || [];
        const nextDelayedAt = delayedHead.length === 2 ? Math.floor(Number(delayedHead[1]) / 0x1000) : null;
        const lastStalledCheck = num(val(4));

        const health = {
            version: version || null,
            paused: paused !== null && paused !== undefined,
            concurrency: num(concurrency),
            rateLimit: rateMax ? { max: rateMax, durationMs: num(duration) } : null,
            limiter: {
                count: limiterCount,
                ttlMs: limiterTtl > 0 ? limiterTtl : null,
                // Only knowable for a global limit; a worker-level limiter's max
                // lives in the worker's options, not in Redis.
                limited: Boolean(rateMax && limiterCount >= rateMax && limiterTtl > 0),
            },
            counts: {
                waiting,
                active: activeCount,
                delayed: num(val(11)) || 0,
                stalledSet: num(val(3)) || 0,
            },
            nextDelayedAt,
            stalledCheck: {
                lastAt: lastStalledCheck,
                // The key's TTL is the worker's stalledInterval countdown.
                nextInMs: Number(val(5)) > 0 ? Number(val(5)) : null,
            },
            activeJobs,
            activeChecked: activeIds.length,
            stalls: {
                recent: stalledEvents.length,
                window: events.length ? { from: events[0].at, to: events[events.length - 1].at } : null,
                topJobs: [...stalledByJob.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
                    .map(([id, count]) => ({ id, count })),
            },
            maxLenEvents: num(maxLenEvents),
            workers: queueWorkers,
        };

        // The same verdict the queues page shows. A blocked queue looks healthy
        // to every check above: its stuck job holds a lock and never stalls.
        // Never fails the panel: without it the other findings still stand.
        health.blocked = null;
        if (!health.paused && waiting > 0 && activeCount > 0) {
            try {
                const [stats] = await this.getThroughput(connectionId, config, { queueNames: [queueName] });
                health.blocked = stats?.blocked ?? null;
            } catch (error) {
                console.error(`[QueueManager] Blocked check failed for ${queueName}: ${error.message}`);
            }
        }

        health.findings = this.healthFindings(health, now);
        return health;
    },

    // Plain-language reasons the queue may not be moving, most serious first.
    healthFindings(h, now) {
        const f = [];
        const lockless = h.activeJobs.filter((j) => j.status === 'no-lock');
        if (h.paused) f.push({ level: 'error', code: 'paused', text: 'The queue is paused: workers take no new jobs until it is resumed.' });
        const blocked = blockedFinding(h.blocked);
        if (blocked) f.push(blocked);
        if (h.workers && h.workers.length === 0 && (h.counts.waiting > 0 || h.counts.active > 0)) {
            f.push({ level: 'error', code: 'no-workers', text: `No worker is connected to this queue, and ${h.counts.waiting} job(s) are waiting.` });
        }
        if (lockless.length > 0) {
            const stuck = h.stalledCheck.lastAt === null || now - h.stalledCheck.lastAt > 5 * 60000;
            f.push({
                level: 'error',
                code: 'lockless-active',
                text: `${lockless.length} active job(s) have no lock: their worker died or blocked the event loop. `
                    + (stuck ? 'No stalled check has run recently, so nothing will move them back to wait.' : 'The next stalled check will move them back to wait or fail them.'),
            });
        }
        if (h.limiter.limited) {
            f.push({ level: 'warn', code: 'rate-limited', text: `Rate limited: ${h.limiter.count}/${h.rateLimit.max} jobs used, window resets in ${Math.ceil(h.limiter.ttlMs / 1000)}s.` });
        }
        if (h.concurrency !== null && h.counts.active >= h.concurrency && h.counts.waiting > 0) {
            f.push({ level: 'warn', code: 'concurrency', text: `At the global concurrency limit (${h.concurrency} active); ${h.counts.waiting} job(s) wait for a slot.` });
        }
        if (h.stalls.recent > 0) {
            f.push({ level: 'warn', code: 'stalls', text: `${h.stalls.recent} stall(s) in the last ${RECENT_EVENTS} events. Jobs that stall repeatedly usually block the event loop (CPU-heavy work) or outlive lockDuration.` });
        }
        if (h.nextDelayedAt && h.nextDelayedAt < now - 60000 && h.workers && h.workers.length > 0) {
            f.push({ level: 'warn', code: 'delayed-overdue', text: 'The earliest delayed job is more than a minute overdue although workers are connected.' });
        }
        if (h.workers === null) f.push({ level: 'info', code: 'no-client-list', text: 'This Redis does not allow CLIENT LIST, so connected workers cannot be shown.' });
        if (f.length === 0) f.push({ level: 'ok', code: 'ok', text: 'Nothing is blocking this queue.' });
        return f;
    },

    async setQueueLimits(connectionId, queueName, config, { concurrency, rateLimit }) {
        const queue = await this.getQueue(connectionId, queueName, config);
        if (concurrency !== undefined) {
            if (concurrency === null) await queue.removeGlobalConcurrency();
            else await queue.setGlobalConcurrency(concurrency);
        }
        if (rateLimit !== undefined) {
            if (rateLimit === null) await queue.removeGlobalRateLimit();
            else await queue.setGlobalRateLimit(rateLimit.max, rateLimit.durationMs);
        }
        return { success: true };
    },

    async clearRateLimitWindow(connectionId, queueName, config) {
        const queue = await this.getQueue(connectionId, queueName, config);
        return { success: true, removed: await queue.removeRateLimitKey() };
    },

    // --- schedulers ------------------------------------------------------------

    // Read straight from Redis on the shared connection. (Going through a
    // BullMQ Queue opened a second Redis connection per queue: ~1.5 s each
    // over an SSH tunnel.)
    async getSchedulers(connectionId, queueName, config, { limit = 200 } = {}) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const repeatKey = queueKey(queueName, 'repeat', prefix);
        const [[, total], [, flat]] = await redis.pipeline()
            .zcard(repeatKey)
            .zrange(repeatKey, 0, limit - 1, 'WITHSCORES')
            .exec();
        const entries = [];
        for (let i = 0; i + 1 < (flat || []).length; i += 2) entries.push({ key: flat[i], next: parseInt(flat[i + 1], 10) });

        const hp = redis.pipeline();
        for (const e of entries) hp.hgetall(queueKey(queueName, `repeat:${e.key}`, prefix));
        const hashes = entries.length ? await hp.exec() : [];
        const schedulers = entries
            .map((e, i) => parseScheduler(e.key, hashes[i]?.[1], e.next))
            .filter(Boolean);
        const now = Date.now();

        const p = redis.pipeline();
        for (const s of schedulers) {
            p.hmget(queueKey(queueName, schedulerJobId(s.key, s.next), prefix), 'name', 'processedOn', 'finishedOn', 'failedReason');
        }
        const rows = schedulers.length ? await p.exec() : [];

        const out = schedulers.map((s, i) => {
            const [name, processedOn, finishedOn, failedReason] = rows[i]?.[1] || [];
            const nextJob = { exists: name !== null && name !== undefined, processedOn: num(processedOn), finishedOn: num(finishedOn), failedReason };
            return classifyScheduler(s, nextJob, now);
        });
        const counts = out.reduce((acc, s) => ({ ...acc, [s.status]: (acc[s.status] || 0) + 1 }), {});
        return { total: Number(total) || 0, shown: out.length, schedulers: out, counts };
    },

    async removeScheduler(connectionId, queueName, config, key) {
        const queue = await this.getQueue(connectionId, queueName, config);
        // Legacy repeatable jobs are keyed "name:id:endDate:tz:pattern".
        const removed = await queue.removeJobScheduler(key) || await queue.removeRepeatableByKey(key);
        if (!removed) throw httpError(404, 'Scheduler not found');
        return { success: true };
    },

    // --- deduplication ---------------------------------------------------------

    // Every deduplication key of a connection, from one SCAN shared by all
    // its queues for a minute. BullMQ keeps no index of these keys, so a
    // per-queue SCAN walked the whole keyspace each time (~2.4 s per queue
    // over an SSH tunnel). Concurrent callers share the scan in flight.
    async scanDedupKeys(connectionId, config, { force = false } = {}) {
        const prefix = resolvePrefix(config);
        const cacheKey = `${connectionId}:${prefix}`;
        this.dedupScanCache ??= new Map();
        this.dedupScanInflight ??= new Map();
        const cached = this.dedupScanCache.get(cacheKey);
        if (!force && cached && Date.now() - cached.at < DEDUP_CACHE_MS) return cached;
        if (this.dedupScanInflight.has(cacheKey)) return this.dedupScanInflight.get(cacheKey);

        const run = (async () => {
            const redis = await connectionManager.getConnection(connectionId, config);
            const head = `${prefix}:`;
            const pattern = `${escapeGlob(head)}*:de:*`;
            const deadline = Date.now() + DEDUP_SCAN_BUDGET_MS;
            const byQueue = new Map();
            let found = 0;
            let cursor = '0';
            let partial = false;
            do {
                const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 10000);
                cursor = next;
                for (const key of batch) {
                    // <prefix>:<queue>:de:<id>; queue names cannot contain ":".
                    const rest = key.slice(head.length);
                    const sep = rest.indexOf(':de:');
                    if (sep <= 0 || rest.slice(0, sep).includes(':')) continue;
                    const queue = rest.slice(0, sep);
                    if (!byQueue.has(queue)) byQueue.set(queue, []);
                    byQueue.get(queue).push(key);
                    found += 1;
                }
                if (cursor !== '0' && (found >= MAX_DEDUP_SCAN_KEYS || Date.now() > deadline)) { partial = true; break; }
            } while (cursor !== '0');
            const result = { at: Date.now(), byQueue, partial };
            this.dedupScanCache.set(cacheKey, result);
            return result;
        })();
        this.dedupScanInflight.set(cacheKey, run);
        try {
            return await run;
        } finally {
            this.dedupScanInflight.delete(cacheKey);
        }
    },

    async getDedupKeys(connectionId, queueName, config, { force = false } = {}) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const base = queueKey(queueName, 'de:', prefix);
        const scan = await this.scanDedupKeys(connectionId, config, { force });
        const keys = scan.byQueue.get(queueName) || [];
        const partial = scan.partial;
        const picked = keys.slice(0, MAX_DEDUP_KEYS);

        let entries = [];
        if (picked.length) {
            const p = redis.pipeline();
            for (const key of picked) p.get(key).pttl(key);
            const rows = await p.exec();
            const raw = picked.map((key, i) => ({
                dedupId: key.slice(base.length),
                jobId: rows[i * 2]?.[1] ?? null,
                ttlMs: Number(rows[i * 2 + 1]?.[1]),
            }));
            const jp = redis.pipeline();
            for (const r of raw) jp.hmget(queueKey(queueName, r.jobId ?? '', prefix), 'name', 'finishedOn', 'failedReason');
            const jobs = await jp.exec();
            entries = raw.map((r, i) => {
                const [name, finishedOn, failedReason] = jobs[i]?.[1] || [];
                const job = r.jobId ? { exists: name !== null && name !== undefined, finishedOn: num(finishedOn), failedReason } : null;
                return classifyDedupKey({ ...r, job });
            });
        }

        const order = { orphan: 0, stale: 1, active: 2, ttl: 3 };
        entries.sort((a, b) => order[a.status] - order[b.status]);
        const events = await recentEvents(redis, prefix, queueName);
        const dropped = countDroppedAdds(events);
        const droppedById = new Map(dropped.map((d) => [d.dedupId, d]));
        for (const e of entries) e.droppedRecently = droppedById.get(e.dedupId)?.dropped || 0;

        return {
            keys: entries,
            total: keys.length,
            partial,
            counts: entries.reduce((acc, e) => ({ ...acc, [e.status]: (acc[e.status] || 0) + 1 }), {}),
            droppedRecently: dropped.slice(0, 20),
            eventsScanned: events.length,
        };
    },

    async releaseDedupKey(connectionId, queueName, config, dedupId) {
        const queue = await this.getQueue(connectionId, queueName, config);
        const removed = await queue.removeDeduplicationKey(dedupId);
        this.dedupScanCache?.delete(`${connectionId}:${resolvePrefix(config)}`);
        if (!removed) throw httpError(404, 'Deduplication key not found');
        return { success: true };
    },

    // --- failure trends ----------------------------------------------------------

    async getFailureTrends(connectionId, queueName, config, { windowMs = 24 * 3600000, buckets = 24 } = {}) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const to = Date.now();
        const from = to - windowMs;

        // failed / completed are scored by finish time.
        const flat = await redis.zrevrangebyscore(queueKey(queueName, 'failed', prefix), to, from,
            'WITHSCORES', 'LIMIT', 0, MAX_TREND_FAILURES);
        const refs = [];
        for (let i = 0; i + 1 < flat.length; i += 2) refs.push({ id: flat[i], at: Number(flat[i + 1]) });

        const failures = [];
        for (let offset = 0; offset < refs.length; offset += 1000) {
            const batch = refs.slice(offset, offset + 1000);
            const p = redis.pipeline();
            for (const r of batch) p.hget(queueKey(queueName, r.id, prefix), 'failedReason');
            const rows = await p.exec();
            batch.forEach((r, i) => failures.push({ ...r, reason: rows[i]?.[1] || null }));
        }

        const size = windowMs / buckets;
        const cp = redis.pipeline();
        for (let i = 0; i < buckets; i++) {
            const start = from + i * size;
            cp.zcount(queueKey(queueName, 'completed', prefix), Math.ceil(start), `(${Math.ceil(start + size)}`);
        }
        const completedCounts = (await cp.exec()).map((r) => Number(r?.[1]) || 0);

        return {
            from,
            to,
            sampled: refs.length >= MAX_TREND_FAILURES,
            ...bucketFailures(failures, { from, to, buckets, completedCounts }),
        };
    },

    // --- payload search ----------------------------------------------------------

    // Walk the chosen states newest-first, reading one field per job inside
    // Redis (field-extract script), and keep jobs whose value matches.
    async searchJobPayloads(connectionId, queueName, config, { states, path, op, value, maxScan = 20000, limit = 100 }) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const deadline = Date.now() + SEARCH_BUDGET_MS;
        const matches = [];
        let scanned = 0;
        let partial = false;

        outer:
        for (const state of states) {
            for (let start = 0; ; start += SEARCH_BATCH) {
                if (scanned >= maxScan || Date.now() > deadline) { partial = true; break outer; }
                const ids = await this.fetchIdRange(redis, queueName, state, start, start + SEARCH_BATCH - 1, prefix);
                if (ids.length === 0) break;
                const refs = ids.map((id) => ({ id, state }));
                const { rows, budgetHit } = await this.extractJobFields(redis, queueName, refs, [path, '@name', ''], { deadline, prefix });
                scanned += rows.length;
                for (const row of rows) {
                    if (row.entity === null) continue; // removed since its id was read
                    if (matchesFilter(row.dedup ?? '', op, value)) {
                        matches.push({ id: row.id, state: row.state, name: row.entity, value: row.dedup });
                        if (matches.length >= limit) break outer;
                    }
                }
                if (budgetHit) { partial = true; break outer; }
                if (ids.length < SEARCH_BATCH) break;
            }
        }

        if (matches.length) {
            const p = redis.pipeline();
            for (const m of matches) p.hmget(queueKey(queueName, m.id, prefix), 'timestamp', 'finishedOn', 'failedReason');
            const rows = await p.exec();
            matches.forEach((m, i) => {
                const [timestamp, finishedOn, failedReason] = rows[i]?.[1] || [];
                Object.assign(m, { timestamp: num(timestamp), finishedOn: num(finishedOn), failedReason: failedReason || null });
            });
        }

        return { matches, scanned, partial, limitHit: matches.length >= limit };
    },
};
