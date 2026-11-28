// Failure triage and bulk retry/remove.
import connectionManager from '../ConnectionManager.js';
import { queueKey, resolvePrefix } from './keys.js';
import { normalizeFailureReason } from './failureReason.js';
import { retryAdvice, latestStack, attemptUse } from './retryAdvice.js';

export const failureMethods = {
    // Group the newest failed jobs by root cause. Only the fields needed for
    // grouping are fetched (HMGET, not HGETALL), so a 1000-job sample stays cheap.
    async getFailureGroups(connectionId, queueName, config, { sampleSize = 500, maxIdsPerGroup = 500 } = {}) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const key = queueKey(queueName, 'failed', prefix);

        const total = await redis.zcard(key);
        if (total === 0) {
            return { queue: queueName, totalFailed: 0, sampled: 0, truncated: false, groups: [] };
        }

        const limit = Math.min(sampleSize, 5000);
        const ids = await redis.zrevrange(key, 0, limit - 1);

        const groups = new Map();
        const batchSize = 500;

        for (let offset = 0; offset < ids.length; offset += batchSize) {
            const batch = ids.slice(offset, offset + batchSize);
            const pipeline = redis.pipeline();
            for (const id of batch) {
                pipeline.hmget(
                    queueKey(queueName, id, prefix),
                    'failedReason', 'name', 'finishedOn', 'attemptsMade', 'atm', 'opts'
                );
            }
            const results = await pipeline.exec();

            results.forEach(([err, row], index) => {
                if (err || !row) return;
                const id = batch[index];
                const [failedReason, jobName, finishedOn, attemptsMade, atm, opts] = row;
                const normalized = normalizeFailureReason(failedReason);

                const group = groups.get(normalized) || {
                    key: normalized,
                    message: failedReason || '(no reason recorded)',
                    count: 0,
                    jobNames: new Set(),
                    ids: [],
                    firstSeen: null,
                    lastSeen: null,
                    maxAttempts: 0,
                    stoppedEarly: 0,
                    usedAllRetries: 0,
                };

                group.count += 1;
                if (jobName) group.jobNames.add(jobName);
                if (group.ids.length < maxIdsPerGroup) group.ids.push(id);

                const finished = Number(finishedOn);
                if (Number.isFinite(finished)) {
                    if (group.firstSeen === null || finished < group.firstSeen) group.firstSeen = finished;
                    if (group.lastSeen === null || finished > group.lastSeen) group.lastSeen = finished;
                }

                const attempts = Number(attemptsMade ?? atm) || 0;
                if (attempts > group.maxAttempts) group.maxAttempts = attempts;
                // Failed with retries to spare = the worker gave up on purpose.
                let allowed = 1;
                try { allowed = Number(JSON.parse(opts || '{}').attempts) || 1; } catch { /* unreadable opts: one attempt */ }
                const use = attemptUse(attempts, allowed);
                group.stoppedEarly += use.stoppedEarly;
                group.usedAllRetries += use.usedAllRetries;

                groups.set(normalized, group);
            });
        }

        // One stack trace per cause (not per job) to see whether the worker
        // threw UnrecoverableError. Bounded: the 50 largest causes.
        const ordered = [...groups.values()].sort((a, b) => b.count - a.count);
        const probe = ordered.slice(0, 50).filter((g) => g.ids.length > 0);
        const stacks = new Map();
        if (probe.length > 0) {
            const stackPipeline = redis.pipeline();
            for (const g of probe) stackPipeline.hget(queueKey(queueName, g.ids[0], prefix), 'stacktrace');
            const rows = await stackPipeline.exec();
            probe.forEach((g, i) => stacks.set(g.key, latestStack(rows[i]?.[1])));
        }
        for (const g of ordered) {
            g.retry = retryAdvice({
                reason: g.message, stack: stacks.get(g.key) ?? null,
                total: g.count, stoppedEarly: g.stoppedEarly, usedAllRetries: g.usedAllRetries,
            });
        }

        return {
            queue: queueName,
            totalFailed: total,
            sampled: ids.length,
            truncated: total > ids.length,
            groups: [...groups.values()]
                .map(g => ({ ...g, jobNames: [...g.jobNames].slice(0, 5) }))
                .sort((a, b) => b.count - a.count),
        };
    },

    // What a list of job ids looks like right now, in one pipeline: does each
    // exist, is it failed, what is it and why did it fail. Read-only.
    async previewJobs(connectionId, queueName, config, ids) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const pipeline = redis.pipeline();
        for (const id of ids) {
            pipeline.hmget(queueKey(queueName, id, prefix), 'name', 'failedReason', 'attemptsMade', 'atm', 'opts', 'stacktrace', 'timestamp');
            pipeline.zscore(queueKey(queueName, 'failed', prefix), id);
        }
        const rows = await pipeline.exec();
        return ids.map((id, i) => {
            const [name, failedReason, attemptsMade, atm, opts, stacktrace, timestamp] = rows[i * 2]?.[1] || [];
            let allowed = 1;
            try { allowed = Number(JSON.parse(opts || '{}').attempts) || 1; } catch { /* one attempt */ }
            const attempts = Number(attemptsMade ?? atm) || 0;
            const failed = rows[i * 2 + 1]?.[1] !== null && rows[i * 2 + 1]?.[1] !== undefined;
            return {
                id,
                exists: timestamp !== null && timestamp !== undefined || name !== null && name !== undefined,
                failed,
                name: name || null,
                reason: failedReason || null,
                retry: failed ? retryAdvice({ reason: failedReason, stack: latestStack(stacktrace), total: 1, ...attemptUse(attempts, allowed) }) : null,
            };
        });
    },

    // Retry or remove an explicit list of job ids, with bounded concurrency so
    // a 500-job selection doesn't open 500 simultaneous operations.
    async bulkJobAction(connectionId, queueName, config, action, ids) {
        const queue = await this.getQueue(connectionId, queueName, config);
        const results = { requested: ids.length, succeeded: 0, failed: [] };
        const concurrency = 10;

        for (let offset = 0; offset < ids.length; offset += concurrency) {
            const batch = ids.slice(offset, offset + concurrency);
            await Promise.all(batch.map(async (id) => {
                try {
                    const job = await queue.getJob(id);
                    if (!job) {
                        results.failed.push({ id, error: 'Job not found' });
                        return;
                    }
                    if (action === 'retry') {
                        await job.retry('failed');
                    } else {
                        await job.remove();
                    }
                    results.succeeded += 1;
                } catch (error) {
                    results.failed.push({ id, error: error.message });
                }
            }));
        }

        return results;
    },

    // Move every failed job back to wait. BullMQ does this in Lua batches, so
    // it stays fast even for tens of thousands of jobs.
    async retryAllFailed(connectionId, queueName, config, batchSize = 1000) {
        const queue = await this.getQueue(connectionId, queueName, config);
        const before = await queue.getJobCountByTypes('failed');
        await queue.retryJobs({ state: 'failed', count: batchSize });
        const after = await queue.getJobCountByTypes('failed');

        return {
            success: true,
            retried: Math.max(0, before - after),
            remaining: after,
            message: `Retried ${Math.max(0, before - after)} failed job(s) in ${queueName}`,
        };
    },
};
