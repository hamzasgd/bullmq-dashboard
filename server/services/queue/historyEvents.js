// Saved job history: the pure parts. No Redis, no database, so it is unit-tested.
//
// BullMQ writes one entry per job step into the queue's events stream. The
// recorder (services/JobHistory.js) reads that stream and keeps one row per
// job in the dashboard's own database, so the record stays after Redis
// removes the job. The dashboard knows no payload field by name: the fields
// saved with a job are the paths a person picked for that queue.

export const MAX_VALUE_LENGTH = 200;
export const MAX_REASON_LENGTH = 300;
export const MAX_HISTORY_DAYS = 90;
// "@name" counts by the job name; everything else is a path into the data.
export const NAME_FIELD = '@name';

const PATH_RE = /^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/;
const TRACKED = new Set(['added', 'active', 'completed', 'failed']);

/** Milliseconds from a stream id ("1795897673395-0"). */
export function streamTime(id) {
    const ms = Number(String(id).split('-')[0]);
    return Number.isFinite(ms) ? ms : null;
}

/** The smallest id after `id`, for reading "everything newer" on any Redis. */
export function nextStreamId(id) {
    const [ms, seq = '0'] = String(id).split('-');
    return `${ms}-${Number(seq) + 1}`;
}

/** -1, 0 or 1. Stream ids order by time, then by sequence. */
export function compareStreamIds(a, b) {
    const [am, as = '0'] = String(a).split('-');
    const [bm, bs = '0'] = String(b).split('-');
    if (Number(am) !== Number(bm)) return Number(am) < Number(bm) ? -1 : 1;
    if (Number(as) !== Number(bs)) return Number(as) < Number(bs) ? -1 : 1;
    return 0;
}

/** Raw XRANGE entries -> the events the recorder cares about. */
export function parseHistoryEvents(entries) {
    const events = [];
    for (const [id, flat] of entries || []) {
        const fields = {};
        for (let i = 0; i + 1 < flat.length; i += 2) fields[flat[i]] = flat[i + 1];
        if (!TRACKED.has(fields.event) || !fields.jobId) continue;
        events.push({
            id,
            at: streamTime(id),
            event: fields.event,
            jobId: String(fields.jobId),
            name: fields.name ?? null,
            reason: fields.failedReason ?? null,
        });
    }
    return events;
}

/**
 * Fold a batch of events into one change per job, in the order they happened.
 * `fresh` is true when the batch holds the job's "added" event: the row starts
 * over (a job id can be used again after the old job is removed).
 */
export function foldEvents(events) {
    const jobs = new Map();
    for (const ev of events) {
        let job = jobs.get(ev.jobId);
        if (!job) {
            job = { jobId: ev.jobId, fresh: false, attempts: 0, firstAt: ev.at };
            jobs.set(ev.jobId, job);
        }
        if (ev.event === 'added') {
            // Start over: whatever came before in this batch was an older job.
            jobs.set(ev.jobId, { jobId: ev.jobId, fresh: true, attempts: 0, firstAt: ev.at,
                name: ev.name, addedAt: ev.at, status: 'waiting' });
        } else if (ev.event === 'active') {
            job.status = 'active';
            job.startedAt = ev.at;
            job.attempts += 1;
            job.finishedAt = null;
            job.reason = null;
        } else if (ev.event === 'completed') {
            job.status = 'completed';
            job.finishedAt = ev.at;
            job.reason = null;
        } else if (ev.event === 'failed') {
            job.status = 'failed';
            job.finishedAt = ev.at;
            job.reason = ev.reason ? String(ev.reason).slice(0, MAX_REASON_LENGTH) : null;
        }
    }
    return [...jobs.values()];
}

const readPath = (data, path) => {
    let value = data;
    for (const key of path.split('.')) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
        if (!Object.hasOwn(value, key)) return undefined;
        value = value[key];
    }
    return value;
};

/**
 * The picked fields of one job, as short text. Only plain values are kept
 * (text, numbers, true/false); a field holding an object or a list is left out.
 */
export function pickFields(data, paths) {
    const out = {};
    if (!data || typeof data !== 'object' || Array.isArray(data)) return out;
    for (const path of paths || []) {
        if (!PATH_RE.test(path)) continue;
        const value = readPath(data, path);
        if (typeof value === 'string' && value !== '') out[path] = value.slice(0, MAX_VALUE_LENGTH);
        else if (typeof value === 'number' || typeof value === 'boolean') out[path] = String(value);
    }
    return out;
}

/** Job data arrives from Redis as JSON text. Bad or non-object data reads as nothing. */
export function parseData(raw) {
    if (typeof raw !== 'string' || raw === '') return undefined;
    try {
        return JSON.parse(raw);
    } catch {
        return undefined;
    }
}

/** A whole number of days from 0 (off) to MAX_HISTORY_DAYS, or null when not valid. */
export function normalizeHistoryDays(value) {
    const days = Number(value ?? 0);
    if (!Number.isInteger(days) || days < 0 || days > MAX_HISTORY_DAYS) return null;
    return days;
}

/** Which field to count by: "@name" or a path. Returns null when not valid. */
export function normalizeCountField(field) {
    if (field === NAME_FIELD) return NAME_FIELD;
    return typeof field === 'string' && PATH_RE.test(field) ? field : null;
}

/** JSON path for SQLite's json_extract over the flat {path: value} object. */
export function jsonPathFor(field) {
    return `$."${field}"`;
}

/**
 * Plain-words headline for a breakdown.
 * rows: [{ value, total }], total: all jobs in the range.
 */
export function breakdownSummary({ rows, total, label, rangeText }) {
    if (!total) return `No jobs were recorded ${rangeText}.`;
    const named = rows.filter((r) => r.value !== null);
    if (named.length === 0) return `${total.toLocaleString('en-US')} jobs were recorded ${rangeText}, none with a value for ${label}.`;
    const top = named[0];
    const share = Math.round((top.total / total) * 100);
    const others = named.length - 1;
    return `${top.value} has ${top.total.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} jobs (${share}%) ${rangeText}`
        + (others > 0 ? `, ahead of ${others} other ${others === 1 ? 'value' : 'values'}.` : '.');
}

/** "in the last hour", "in the last 24 hours", "in the last 7 days". */
export function rangeWords(hours) {
    if (hours === 1) return 'in the last hour';
    if (hours < 48 || hours % 24 !== 0) return `in the last ${hours} hours`;
    return `in the last ${hours / 24} days`;
}
