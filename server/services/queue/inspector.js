// Job inspector: everything needed to debug one job - state, lock, timeline
// from the events stream, attempts with their errors, logs, and its place in
// a flow (parent chain and children). Read-only except the actions at the end.
import connectionManager from '../ConnectionManager.js';
import { retryAdvice, latestStack, attemptUse } from './retryAdvice.js';
import { queueKey, resolvePrefix } from './keys.js';
import {
    parseStreamEntries, streamIdTime, buildAttempts, buildTimeline, parseJobKey, copyableOpts,
} from './inspect.js';

// The events stream is capped (10k by default) but can be raised, so the scan
// for one job's events is bounded by entries and time.
const EVENT_SCAN_BATCH = 1000;
const EVENT_SCAN_MAX = 50000;
const EVENT_SCAN_BUDGET_MS = 3000;
// After a finished job's last event, keep reading this long for late events
// (retries-exhausted, removed) before stopping.
const FINISHED_TAIL_MS = 60000;
// job.timestamp comes from the producer's clock, stream ids from the Redis
// server's; start reading this far before the job's timestamp to absorb skew.
const CLOCK_SKEW_MS = 60000;
const MAX_CHILDREN = 100;
const MAX_ANCESTORS = 10;

async function loadJob(qm, connectionId, queueName, config, jobId) {
    const queue = await qm.getQueue(connectionId, queueName, config);
    const job = await queue.getJob(jobId);
    if (!job) {
        const err = new Error('Job not found');
        err.status = 404;
        throw err;
    }
    return { queue, job };
}

// Read this job's entries from the events stream, starting at its creation
// time. Returns the events plus how far the stream reaches back, so the UI can
// say when early history was trimmed.
async function readJobEvents(redis, prefix, queueName, job) {
    const key = queueKey(queueName, 'events', prefix);
    const oldest = await redis.xrange(key, '-', '+', 'COUNT', 1);
    const streamStart = oldest.length ? streamIdTime(oldest[0][0]) : null;
    if (streamStart === null) {
        return { events: [], streamStart: null, truncated: Boolean(job.timestamp), partial: false };
    }

    const from = Math.max(0, (job.timestamp || 0) - CLOCK_SKEW_MS);
    const stopAfter = job.finishedOn && !['active', 'waiting', 'delayed', 'prioritized', 'waiting-children'].includes(job.state)
        ? job.finishedOn + FINISHED_TAIL_MS
        : Infinity;
    const deadline = Date.now() + EVENT_SCAN_BUDGET_MS;

    const events = [];
    let cursor = `${from}-0`;
    let scanned = 0;
    let partial = false;
    for (;;) {
        const batch = await redis.xrange(key, cursor, '+', 'COUNT', EVENT_SCAN_BATCH);
        if (batch.length === 0) break;
        scanned += batch.length;
        events.push(...parseStreamEntries(batch, job.id));
        const lastId = batch[batch.length - 1][0];
        if (batch.length < EVENT_SCAN_BATCH || streamIdTime(lastId) > stopAfter) break;
        if (scanned >= EVENT_SCAN_MAX || Date.now() > deadline) { partial = true; break; }
        cursor = `(${lastId}`;
    }

    return {
        events,
        streamStart,
        // The job's own creation event is gone and the stream starts after it
        // was created: the stream was trimmed past its early history.
        truncated: Boolean(job.timestamp) && streamStart > job.timestamp
            && !events.some((ev) => ev.event === 'added' || ev.event === 'delayed'),
        partial,
        scanned,
    };
}

function describeJob(job, state) {
    return {
        id: job.id,
        name: job.name,
        state,
        data: job.data,
        opts: job.opts,
        progress: job.progress,
        returnvalue: job.returnvalue,
        attemptsMade: job.attemptsMade,
        attemptsStarted: job.attemptsStarted ?? null,
        stalledCounter: job.stalledCounter ?? 0,
        maxAttempts: job.opts?.attempts || 1,
        failedReason: job.failedReason || null,
        stacktrace: job.stacktrace || [],
        timestamp: job.timestamp,
        processedOn: job.processedOn || null,
        finishedOn: job.finishedOn || null,
        delay: job.delay || 0,
        priority: job.priority || 0,
        parentKey: job.parentKey || null,
        repeatJobKey: job.repeatJobKey || null,
        deduplicationId: job.deduplicationId || null,
        processedBy: job.processedBy || null,
    };
}

export const inspectorMethods = {
    async inspectJob(connectionId, queueName, config, jobId) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const { job } = await loadJob(this, connectionId, queueName, config, jobId);
        const state = await job.getState();
        const info = describeJob(job, state);

        const [lockRes, logCountRes, delayedRes] = await redis.pipeline()
            .pttl(queueKey(queueName, `${job.id}:lock`, prefix))
            .llen(queueKey(queueName, `${job.id}:logs`, prefix))
            .zscore(queueKey(queueName, 'delayed', prefix), job.id)
            .exec();
        // The real due time. timestamp + delay is wrong after changeDelay or a
        // backoff retry, which count from "now"; BullMQ stores due * 0x1000 + n.
        const delayedScore = Number(delayedRes?.[1]);
        info.dueAt = state === 'delayed' && delayedScore > 0 ? Math.floor(delayedScore / 0x1000) : null;
        const lockTtl = Number(lockRes?.[1]);
        info.lock = { held: lockTtl > 0 || lockTtl === -1, ttlMs: lockTtl > 0 ? lockTtl : null };
        info.logCount = Number(logCountRes?.[1]) || 0;

        const stream = await readJobEvents(redis, prefix, queueName, info);
        const { attempts, source } = buildAttempts(info, stream.events);
        // Only a failed job can be retried from here; say whether that is worth it.
        const retry = state === 'failed'
            ? retryAdvice({ reason: info.failedReason, stack: latestStack(info.stacktrace), total: 1, ...attemptUse(info.attemptsMade, info.maxAttempts) })
            : null;
        return {
            job: info,
            retry,
            timeline: buildTimeline(info, stream.events),
            attempts,
            attemptsSource: source,
            events: {
                streamStart: stream.streamStart,
                truncated: stream.truncated,
                partial: stream.partial,
                scanned: stream.scanned || 0,
            },
        };
    },

    // Newest-last pages of job.log() lines. `tail` reads the last N lines.
    async getJobLogs(connectionId, queueName, config, jobId, { start = 0, end = 199, tail = false } = {}) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const key = queueKey(queueName, `${jobId}:logs`, prefix);
        const count = await redis.llen(key);
        let from = start;
        let to = end;
        if (tail) {
            const size = end - start + 1;
            from = Math.max(0, count - size);
            to = count - 1;
        }
        const logs = count > 0 ? await redis.lrange(key, from, to) : [];
        return { logs, count, start: from };
    },

    // Where the job sits in a flow: its ancestor chain (nearest first) and its
    // direct children grouped by outcome. Keys may point at other queues, and
    // even other prefixes; `sameConnection` says whether the UI can link them.
    async getJobFlow(connectionId, queueName, config, jobId) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const selfKey = queueKey(queueName, jobId, prefix);

        const describeKey = (key) => {
            const parsed = parseJobKey(key) || { prefix: null, queueName: null, id: key };
            return { key, ...parsed, sameConnection: parsed.prefix === prefix };
        };

        // Ancestors: follow parentKey up, bounded.
        const ancestors = [];
        let currentKey = selfKey;
        for (let depth = 0; depth < MAX_ANCESTORS; depth++) {
            const [parentKey] = await redis.hmget(currentKey, 'parentKey');
            if (!parentKey) break;
            const [name, finishedOn, failedReason] = await redis.hmget(parentKey, 'name', 'finishedOn', 'failedReason');
            ancestors.push({
                ...describeKey(parentKey),
                name,
                exists: name !== null,
                finished: Boolean(finishedOn),
                failed: Boolean(failedReason),
            });
            currentKey = parentKey;
        }

        const depKey = (suffix) => `${selfKey}:${suffix}`;
        const counts = await redis.pipeline()
            .hlen(depKey('processed'))
            .scard(depKey('dependencies'))
            .hlen(depKey('failed'))
            .zcard(depKey('unsuccessful'))
            .exec();
        const [processedCount, pendingCount, ignoredCount, failedCount] = counts.map((r) => Number(r?.[1]) || 0);

        const lists = await redis.pipeline()
            .hscan(depKey('processed'), 0, 'COUNT', MAX_CHILDREN)
            .sscan(depKey('dependencies'), 0, 'COUNT', MAX_CHILDREN)
            .hscan(depKey('failed'), 0, 'COUNT', MAX_CHILDREN)
            .zrange(depKey('unsuccessful'), 0, MAX_CHILDREN - 1)
            .exec();
        const pairs = (flat) => {
            const out = [];
            for (let i = 0; i + 1 < (flat || []).length; i += 2) out.push([flat[i], flat[i + 1]]);
            return out;
        };
        const children = [
            ...pairs(lists[0]?.[1]?.[1]).slice(0, MAX_CHILDREN).map(([key, value]) => ({ key, status: 'completed', value })),
            ...(lists[1]?.[1]?.[1] || []).slice(0, MAX_CHILDREN).map((key) => ({ key, status: 'pending' })),
            ...pairs(lists[2]?.[1]?.[1]).slice(0, MAX_CHILDREN).map(([key, value]) => ({ key, status: 'ignored', reason: value })),
            ...(lists[3]?.[1] || []).map((key) => ({ key, status: 'failed' })),
        ];

        if (children.length > 0) {
            const pipeline = redis.pipeline();
            for (const c of children) pipeline.hmget(c.key, 'name', 'failedReason', 'processedOn', 'finishedOn');
            const hashes = await pipeline.exec();
            children.forEach((c, i) => {
                const [name, failedReason, processedOn, finishedOn] = hashes[i]?.[1] || [];
                Object.assign(c, describeKey(c.key), {
                    name: name ?? null,
                    exists: name !== null && name !== undefined,
                    reason: c.reason || failedReason || null,
                    processedOn: processedOn ? Number(processedOn) : null,
                    finishedOn: finishedOn ? Number(finishedOn) : null,
                });
                // A pending child that has started is running, not just waiting.
                if (c.status === 'pending' && processedOn && !finishedOn) c.status = 'active';
                if (c.value !== undefined) {
                    try { c.value = JSON.parse(c.value); } catch { /* keep raw */ }
                }
            });
        }

        return {
            ancestors,
            children,
            counts: {
                completed: processedCount,
                pending: pendingCount,
                ignored: ignoredCount,
                failed: failedCount,
                total: processedCount + pendingCount + ignoredCount + failedCount,
            },
            truncated: children.length < processedCount + pendingCount + ignoredCount + failedCount,
            isFlow: ancestors.length > 0 || processedCount + pendingCount + ignoredCount + failedCount > 0,
        };
    },

    // --- actions ------------------------------------------------------------

    // Retry works on failed and (BullMQ 5) completed jobs; pick the right one.
    async retryJobAnyState(connectionId, queueName, config, jobId) {
        const { job } = await loadJob(this, connectionId, queueName, config, jobId);
        const state = await job.getState();
        if (state !== 'failed' && state !== 'completed') {
            throw Object.assign(new Error(`Only failed or completed jobs can be retried (job is ${state})`), { status: 409 });
        }
        await job.retry(state);
        return { success: true, from: state };
    },

    async removeJobWithOptions(connectionId, queueName, config, jobId, { removeChildren = true } = {}) {
        const { job } = await loadJob(this, connectionId, queueName, config, jobId);
        await job.remove({ removeChildren });
        return { success: true };
    },

    async changeJobDelay(connectionId, queueName, config, jobId, delayMs) {
        const { job } = await loadJob(this, connectionId, queueName, config, jobId);
        const state = await job.getState();
        if (state !== 'delayed') {
            throw Object.assign(new Error(`Only delayed jobs can be rescheduled (job is ${state})`), { status: 409 });
        }
        await job.changeDelay(delayMs);
        return { success: true };
    },

    // Replace job.data. Refused while active: the worker holds its own copy and
    // would overwrite or ignore the edit.
    async updateJobData(connectionId, queueName, config, jobId, data) {
        const { job } = await loadJob(this, connectionId, queueName, config, jobId);
        const state = await job.getState();
        if (state === 'active') {
            throw Object.assign(new Error('Cannot edit an active job; a worker is processing it'), { status: 409 });
        }
        await job.updateData(data);
        return { success: true };
    },

    // Add a new job with the same name, data and options (minus id, parent,
    // repeat and dedupe), e.g. to re-run a completed job without touching it.
    async duplicateJob(connectionId, queueName, config, jobId) {
        const { queue, job } = await loadJob(this, connectionId, queueName, config, jobId);
        const copy = await queue.add(job.name, job.data, copyableOpts(job.opts));
        return { success: true, id: copy.id };
    },
};
