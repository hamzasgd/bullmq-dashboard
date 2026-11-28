// Pure analysis for the queue debug tools: stalled/lockless active jobs, job
// schedulers, deduplication keys, failure trends and payload filters. No Redis,
// no database, so it is unit-tested. The Redis reads live in debugTools.js.
import { normalizeFailureReason } from './failureReason.js';

// --- active jobs and stalls ---------------------------------------------------

// An active job must hold `<id>:lock`, renewed by its worker. Without one the
// next stalled check moves it back to wait (or fails it past maxStalledCount);
// if no worker runs stalled checks, it stays in active forever.
export function classifyActiveJob({ id, name, lockTtl, processedOn, stalledCounter, now }) {
    const hasLock = lockTtl > 0 || lockTtl === -1;
    return {
        id,
        name,
        processedOn: processedOn || null,
        runningMs: processedOn ? Math.max(0, now - processedOn) : null,
        stalledCounter: stalledCounter || 0,
        lockTtlMs: lockTtl > 0 ? lockTtl : null,
        status: hasLock ? 'locked' : 'no-lock',
    };
}

// --- schedulers ---------------------------------------------------------------

// A scheduler's next run is the delayed job `repeat:<id>:<nextMillis>`. Workers
// create the following one when they process it, so:
//   scheduled  next run is in the future and its job exists
//   overdue    next run passed but its job hasn't started: no worker is taking it
//   running    its job has started
//   missing    its job is gone: the scheduler will never fire again
//   ended      past its limit / end date
export const OVERDUE_GRACE_MS = 60000;

// One entry of `<prefix>:<queue>:repeat` (zset member + score) and its
// `repeat:<id>` hash, read the way BullMQ's JobScheduler does. Legacy
// repeatable jobs have no hash; their member is "name:id:endDate:tz:pattern".
export function parseScheduler(key, hash, next) {
    const h = hash && Object.keys(hash).length ? hash : null;
    const int = (v) => (v === undefined || v === null || v === '' ? undefined : parseInt(v, 10));
    if (h) {
        const out = { key, name: h.name, next };
        if (h.ic) out.iterationCount = int(h.ic);
        if (h.limit) out.limit = int(h.limit);
        if (h.startDate) out.startDate = int(h.startDate);
        if (h.endDate) out.endDate = int(h.endDate);
        if (h.tz) out.tz = h.tz;
        if (h.pattern) out.pattern = h.pattern;
        if (h.every) out.every = int(h.every);
        if (h.offset) out.offset = int(h.offset);
        if (h.data || h.opts) {
            const parse = (v) => { try { return JSON.parse(v); } catch { return v; } };
            out.template = {};
            if (h.data) out.template.data = parse(h.data);
            if (h.opts) out.template.opts = parse(h.opts);
        }
        return out;
    }
    if (!key.includes(':')) return null; // hash missing for a new-style scheduler
    const parts = key.split(':');
    return {
        key,
        name: parts[0],
        id: parts[1] || null,
        endDate: parseInt(parts[2], 10) || null,
        tz: parts[3] || null,
        pattern: parts.slice(4).join(':') || null,
        next,
    };
}

export function schedulerJobId(schedulerId, next) {
    return `repeat:${schedulerId}:${next}`;
}

export function classifyScheduler(scheduler, nextJob, now) {
    const legacy = typeof scheduler.key === 'string' && scheduler.key.includes(':') && !scheduler.template && !scheduler.every && scheduler.id !== undefined;
    const out = {
        key: scheduler.key,
        name: scheduler.name,
        pattern: scheduler.pattern || null,
        every: scheduler.every || null,
        tz: scheduler.tz || null,
        next: scheduler.next || null,
        iterationCount: scheduler.iterationCount ?? null,
        limit: scheduler.limit ?? null,
        endDate: scheduler.endDate || null,
        legacy,
        nextJobId: !legacy && scheduler.next ? schedulerJobId(scheduler.key, scheduler.next) : null,
        template: scheduler.template || null,
    };

    if ((out.limit && out.iterationCount >= out.limit) || (out.endDate && out.endDate < now)) {
        return { ...out, status: 'ended' };
    }
    if (legacy || !nextJob) return { ...out, status: legacy ? 'legacy' : 'unknown' };
    if (!nextJob.exists) return { ...out, status: 'missing' };
    if (nextJob.processedOn && !nextJob.finishedOn) return { ...out, status: 'running' };
    if (out.next && out.next < now - OVERDUE_GRACE_MS && !nextJob.processedOn) {
        return { ...out, status: 'overdue', overdueMs: now - out.next };
    }
    return { ...out, status: 'scheduled' };
}

// --- deduplication ------------------------------------------------------------

// `<prefix>:<queue>:de:<id>` holds the job id that owns a deduplication id.
// While the key exists, adds with that id are dropped ("deduplicated").
//   active     owner job not finished yet: deduplicating as intended
//   ttl        owner finished; the key lives on until its TTL (a time window)
//   orphan     owner job is gone and the key never expires: every future add
//              with this id is silently dropped
//   stale      owner gone, key still expiring on its own
export function classifyDedupKey({ dedupId, jobId, ttlMs, job }) {
    const expires = ttlMs > 0;
    let status;
    if (!job || !job.exists) status = expires ? 'stale' : 'orphan';
    else if (job.finishedOn) status = expires ? 'ttl' : 'orphan';
    else status = 'active';
    return {
        dedupId,
        jobId,
        ttlMs: expires ? ttlMs : null,
        jobState: !job || !job.exists ? 'removed' : job.finishedOn ? (job.failedReason ? 'failed' : 'completed') : 'pending',
        status,
    };
}

// Count recent "deduplicated" events per deduplication id: adds that were dropped.
export function countDroppedAdds(events) {
    const byId = new Map();
    for (const ev of events) {
        if (ev.event !== 'deduplicated') continue;
        const id = ev.fields.deduplicationId;
        if (!id) continue;
        const entry = byId.get(id) || { dedupId: id, dropped: 0, lastAt: null };
        entry.dropped += 1;
        entry.lastAt = Math.max(entry.lastAt || 0, ev.at || 0);
        byId.set(id, entry);
    }
    return [...byId.values()].sort((a, b) => b.dropped - a.dropped);
}

// --- failure trends -----------------------------------------------------------

// Bucket failures (finishedOn, failedReason) into `buckets` equal slots over
// [from, to), grouped by normalized cause. Returns per-cause series plus totals.
export function bucketFailures(failures, { from, to, buckets, completedCounts = null, maxCauses = 8 }) {
    const size = (to - from) / buckets;
    const totals = new Array(buckets).fill(0);
    const causes = new Map();

    for (const f of failures) {
        if (f.at < from || f.at >= to) continue;
        const slot = Math.min(buckets - 1, Math.floor((f.at - from) / size));
        totals[slot] += 1;
        const key = normalizeFailureReason(f.reason);
        const entry = causes.get(key) || { key, sample: f.reason || '', count: 0, series: new Array(buckets).fill(0), lastAt: 0, jobIds: [] };
        entry.count += 1;
        entry.series[slot] += 1;
        entry.lastAt = Math.max(entry.lastAt, f.at);
        if (entry.jobIds.length < 20) entry.jobIds.push(f.id);
        causes.set(key, entry);
    }

    const sorted = [...causes.values()].sort((a, b) => b.count - a.count);
    const top = sorted.slice(0, maxCauses);
    // A cause is "new" when it has no failures in the first half of the window.
    const half = Math.floor(buckets / 2);
    for (const c of top) {
        c.isNew = c.series.slice(0, half).every((n) => n === 0);
        // Rising: second half has at least twice the first half (and >= 3).
        const first = c.series.slice(0, half).reduce((a, b) => a + b, 0);
        const second = c.series.slice(half).reduce((a, b) => a + b, 0);
        c.rising = !c.isNew && second >= 3 && second >= first * 2;
    }

    const failureRate = completedCounts
        ? totals.map((failed, i) => {
            const done = failed + (completedCounts[i] || 0);
            return done > 0 ? failed / done : null;
        })
        : null;

    return {
        bucketMs: size,
        starts: totals.map((_, i) => Math.round(from + i * size)),
        totals,
        completed: completedCounts,
        failureRate,
        causes: top,
        otherCauses: sorted.length - top.length,
        total: totals.reduce((a, b) => a + b, 0),
    };
}

// --- payload search -----------------------------------------------------------

export const SEARCH_OPS = ['eq', 'neq', 'contains', 'starts', 'exists', 'missing', 'gt', 'lt'];

// `value` is what the field extractor returns: a string for scalars, '' for a
// missing field or a non-scalar (object/array).
export function matchesFilter(value, op, needle) {
    const v = value ?? '';
    switch (op) {
        case 'eq': return v === String(needle);
        case 'neq': return v !== '' && v !== String(needle);
        case 'contains': return v !== '' && v.toLowerCase().includes(String(needle).toLowerCase());
        case 'starts': return v !== '' && v.toLowerCase().startsWith(String(needle).toLowerCase());
        case 'exists': return v !== '';
        case 'missing': return v === '';
        case 'gt':
        case 'lt': {
            if (v === '') return false;
            const a = Number(v);
            const b = Number(needle);
            if (Number.isNaN(a) || Number.isNaN(b)) return false;
            return op === 'gt' ? a > b : a < b;
        }
        default: return false;
    }
}

// --- blocked queue ---------------------------------------------------------------

// "1m 25s", "480ms": short, for a sentence.
export function humanDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return 'an unknown time';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
    const h = Math.floor(m / 60);
    return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

// The Health finding for a queue that detectBlocked (throughputState.js) says
// is blocked: jobs waiting behind one job that runs far longer than usual
// while nothing finishes. The job still renews its lock, so none of the other
// checks (no lock, stalled, paused, limits) see anything wrong.
export function blockedFinding(blocked) {
    if (!blocked) return null;
    const job = blocked.jobId ? `job ${blocked.jobId}` : 'one job';
    return {
        level: 'error',
        code: 'blocked',
        text: `Blocked: ${blocked.waiting} job(s) wait behind ${job}, which has been running for ${humanDuration(blocked.runningMs)}. `
            + `Jobs in this queue normally take about ${humanDuration(blocked.typicalMs)}, and nothing has finished for ${humanDuration(blocked.quietMs)}. `
            + 'Its worker still holds the lock, so BullMQ will not move it: the worker is waiting on something that never answers '
            + '(a request without a time limit, a lock, a hung connection). Restarting that worker lets the queue move again; '
            + 'the job is then retried, so if it hangs the same way it needs a time limit of its own.',
    };
}
