// Throughput, processing time and backlog ETA per queue.
import connectionManager from '../ConnectionManager.js';
import { queueKey, resolvePrefix, DEFAULT_PREFIX } from './keys.js';
import { summarize, analyzeEventSample } from './stats.js';
import { classifyQueue, detectBlocked, estimateConcurrency, splitBacklog } from './throughputState.js';

// Active jobs read per queue when looking for the longest-running one. A lane
// has one; a queue with more workers than this still gets a fair sample.
const ACTIVE_SAMPLE = 20;

export const throughputMethods = {
    // Fallback processing-time sample for queues that are idle right now: read
    // processedOn/finishedOn off the newest retained completed/failed jobs.
    // Only the three timing fields are fetched, so payloads stay small.
    async sampleRetainedDurations(redis, queueName, sampleSize = 100, prefix = DEFAULT_PREFIX) {
        const pipeline = redis.pipeline();
        pipeline.zrevrange(queueKey(queueName, 'completed', prefix), 0, sampleSize - 1);
        pipeline.zrevrange(queueKey(queueName, 'failed', prefix), 0, Math.floor(sampleSize / 2) - 1);
        const [[, completedIds], [, failedIds]] = await pipeline.exec();

        const ids = [...(completedIds || []), ...(failedIds || [])];
        if (ids.length === 0) return { durations: [], waits: [] };

        const fieldsPipeline = redis.pipeline();
        for (const id of ids) {
            fieldsPipeline.hmget(queueKey(queueName, id, prefix), 'timestamp', 'processedOn', 'finishedOn', 'ats', 'atm');
        }
        const results = await fieldsPipeline.exec();

        const durations = [];
        const waits = [];
        for (const [err, row] of results) {
            if (err || !row) continue;
            const createdAt = Number(row[0]);
            const processedOn = Number(row[1]);
            const finishedOn = Number(row[2]);
            if (Number.isFinite(processedOn) && Number.isFinite(finishedOn) && finishedOn >= processedOn) {
                durations.push(finishedOn - processedOn);
            }
            // processedOn is the LAST attempt's start; for a retried job that
            // includes earlier attempts and backoff, so it is not queue wait.
            const attempts = Math.max(Number(row[3]) || 0, Number(row[4]) || 0);
            if (attempts <= 1 && Number.isFinite(createdAt) && Number.isFinite(processedOn) && processedOn >= createdAt) {
                waits.push(processedOn - createdAt);
            }
        }
        return { durations, waits };
    },

    // For queues that have jobs both waiting and running: the active job that
    // has been running longest. Two pipelines whatever the number of queues,
    // and none at all when nothing is waiting. Never throws: this only feeds
    // the "blocked" verdict, and the rest of the page must not depend on it.
    async readLongestActive(redis, names, counts, prefix = DEFAULT_PREFIX, now = Date.now()) {
        const out = new Map();
        const wanted = names.filter((name) => {
            const c = counts[name] || {};
            return (c.active || 0) > 0 && splitBacklog(c).ready > 0;
        });
        if (wanted.length === 0) return out;
        try {
            const listPipeline = redis.pipeline();
            for (const name of wanted) listPipeline.lrange(queueKey(name, 'active', prefix), 0, ACTIVE_SAMPLE - 1);
            const lists = await listPipeline.exec();

            const lookups = [];
            const hashPipeline = redis.pipeline();
            wanted.forEach((name, i) => {
                for (const id of lists[i]?.[1] || []) {
                    lookups.push({ name, id });
                    hashPipeline.hget(queueKey(name, id, prefix), 'processedOn');
                }
            });
            if (lookups.length === 0) return out;
            const rows = await hashPipeline.exec();
            lookups.forEach(({ name, id }, i) => {
                const startedAt = Number(rows[i]?.[1]);
                if (!Number.isFinite(startedAt) || startedAt <= 0) return;
                const runningMs = Math.max(0, now - startedAt);
                const current = out.get(name);
                if (!current || runningMs > current.runningMs) out.set(name, { jobId: id, startedAt, runningMs });
            });
        } catch (error) {
            console.error(`[QueueManager] Longest-active read failed: ${error.message}`);
        }
        return out;
    },

    // Throughput, processing time and backlog ETA per queue.
    async getThroughput(connectionId, config, {
        queueNames = null,
        windowMs = 15 * 60 * 1000,
        maxEntries = 2000,
        includeSeries = false,
        // The retained-duration fallback does extra sequential Redis reads per
        // queue. That's fine for a single-queue detail request, but across all
        // queues it multiplies into dozens of round trips and can time the
        // whole overview out on a slow link. Only enable it for a focused query.
        allowRetainedFallback = null,
        // When set, each queue also gets `waitRecent`: queue wait of only the
        // jobs that started in the last recentWaitMs (see analyzeEventSample).
        recentWaitMs = null,
    } = {}) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const names = queueNames && queueNames.length
            ? queueNames
            : await this.listQueues(connectionId, config);
        if (names.length === 0) return [];

        // Default: only allow the per-queue fallback when a small set was asked
        // for (the expand fetches exactly one queue).
        const useRetainedFallback = allowRetainedFallback === null
            ? names.length <= 3
            : allowRetainedFallback;

        const counts = await this.getQueueCountsBulk(connectionId, config, names);
        const now = Date.now();
        const minId = `${now - windowMs}-0`;

        // Two stream reads per queue in a single pipeline. The min-id bound means
        // idle queues return almost nothing, so cost tracks actual activity.
        const pipeline = redis.pipeline();
        for (const name of names) {
            const key = queueKey(name, 'events', prefix);
            pipeline.xrevrange(key, '+', minId, 'COUNT', maxEntries);
            pipeline.xrange(key, '-', '+', 'COUNT', 1);
        }
        const results = await pipeline.exec();
        const longestActive = await this.readLongestActive(redis, names, counts, prefix, now);

        const stats = [];
        for (let i = 0; i < names.length; i++) {
            const name = names[i];
            const [sampleErr, sample] = results[i * 2] || [];
            const [firstErr, first] = results[i * 2 + 1] || [];

            const entries = sampleErr ? [] : (sample || []);
            const firstStreamEntry = firstErr ? null : (first && first[0]) || null;

            const analysis = analyzeEventSample(entries, firstStreamEntry, {
                windowMs, maxEntries, includeSeries, now, recentWaitMs,
            });

            const queueCounts = counts[name] || {};
            let duration = analysis.duration;
            let wait = analysis.wait;

            // No completions inside the window: fall back to retained job timings
            // so an idle queue still reports how long its jobs typically take.
            // Skipped in the all-queues overview to keep it to one round trip.
            if (useRetainedFallback && duration.samples === 0 && ((queueCounts.completed || 0) > 0 || (queueCounts.failed || 0) > 0)) {
                try {
                    const sampled = await this.sampleRetainedDurations(redis, name, 100, prefix);
                    if (sampled.durations.length) {
                        duration = { source: 'retained-jobs', ...summarize(sampled.durations) };
                    }
                    if (wait.samples === 0 && sampled.waits.length) {
                        wait = summarize(sampled.waits);
                    }
                } catch (error) {
                    console.error(`[QueueManager] Duration fallback failed for ${name}: ${error.message}`);
                }
            }

            const classified = classifyQueue({ counts: queueCounts, rate: analysis.rate, paused: !!queueCounts.paused, now });
            const running = longestActive.get(name) || null;
            const blocked = queueCounts.paused ? null : detectBlocked({
                backlog: classified.backlog,
                longestActive: running,
                duration,
                lastFinishedAt: analysis.lastFinishedAt,
                now,
            });

            stats.push({
                name,
                paused: !!queueCounts.paused,
                counts: queueCounts,
                backlog: classified.backlog,
                window: { ...analysis.window, source: 'events' },
                events: analysis.events,
                rate: analysis.rate,
                duration,
                wait,
                waitRecent: analysis.waitRecent,
                lastFinishedAt: analysis.lastFinishedAt,
                longestActive: running,
                blocked,
                estimatedConcurrency: estimateConcurrency(analysis.rate.processedPerMin, duration.avgMs),
                state: classified.state,
                eta: classified.eta,
                series: analysis.series,
            });
        }

        return stats;
    },
};
