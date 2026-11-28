// Pure helpers for the job inspector: turning a job hash plus the queue's
// events stream into a timeline and a list of attempts, and reading flow
// (parent/child) keys. No Redis, no database, so it is unit-tested.
//
// What BullMQ writes to `<prefix>:<queue>:events` for one job (5.x Lua):
//   added            job stored (field: name)
//   delayed          stored or moved to the delayed set (field: delay = due time)
//   waiting          moved to wait (field: prev) - prev=active means the attempt
//                    failed and is being retried immediately
//   active           a worker picked it up: an attempt starts
//   progress         job.updateProgress (field: data)
//   completed        attempt succeeded (field: returnvalue)
//   failed           attempt failed for good (field: failedReason)
//   retries-exhausted after the final failed attempt
//   stalled          lock expired while active; job goes back to wait
//   removed, waiting-children, deduplicated, debounced, duplicated
// An attempt that fails but will be retried emits only waiting/delayed, with
// no reason, so its error has to come from the job's `stacktrace` list.

// "1732700000000-3" -> 1732700000000
export function streamIdTime(id) {
    const ms = parseInt(String(id).split('-')[0], 10);
    return Number.isNaN(ms) ? null : ms;
}

// XRANGE reply [[id, [k1, v1, k2, v2]], ...] -> events for one job id.
export function parseStreamEntries(entries, jobId) {
    const wanted = String(jobId);
    const events = [];
    for (const entry of entries || []) {
        if (!Array.isArray(entry) || !Array.isArray(entry[1])) continue;
        const [id, flat] = entry;
        const fields = {};
        for (let i = 0; i + 1 < flat.length; i += 2) fields[flat[i]] = flat[i + 1];
        if (fields.jobId !== wanted || !fields.event) continue;
        const { event, jobId: _ignored, ...rest } = fields;
        events.push({ streamId: id, at: streamIdTime(id), event, fields: rest });
    }
    return events;
}

// A job key is `<prefix>:<queue>:<id>`. BullMQ 5 rejects ":" in queue names
// and custom job ids, so the last two segments are the queue and the id and
// everything before them is the prefix (which may itself hold a colon).
export function parseJobKey(key) {
    if (typeof key !== 'string') return null;
    const parts = key.split(':');
    if (parts.length < 3) return null;
    const id = parts[parts.length - 1];
    const queueName = parts[parts.length - 2];
    const prefix = parts.slice(0, -2).join(':');
    if (!id || !queueName || !prefix) return null;
    return { prefix, queueName, id };
}

// The first line of a stack trace is "Error: message".
export function stackMessage(stack) {
    if (typeof stack !== 'string') return null;
    const first = stack.split('\n')[0].trim();
    return first || null;
}

const TERMINAL = new Set(['completed', 'failed', 'stalled']);

// Split the events into attempts. An attempt opens at `active` and closes at
// the next completed / failed / stalled, or at waiting(prev=active) /
// delayed (a retry). Errors are paired with `stacktrace` newest-first: BullMQ
// pushes one stack per failed attempt and trims the oldest beyond its limit.
export function buildAttempts(job, events) {
    const attempts = [];
    let open = null;

    const close = (outcome, at, extra = {}) => {
        if (!open) return;
        open.endedAt = at;
        open.outcome = outcome;
        open.durationMs = at != null && open.startedAt != null ? at - open.startedAt : null;
        Object.assign(open, extra);
        attempts.push(open);
        open = null;
    };

    for (const ev of events) {
        if (ev.event === 'active') {
            // A second `active` with no close means events were lost; keep both.
            if (open) close('unknown', null);
            open = { number: attempts.length + 1, startedAt: ev.at, reason: null };
            continue;
        }
        if (!open) continue;
        if (ev.event === 'completed') close('completed', ev.at);
        else if (ev.event === 'failed') close('failed', ev.at, { reason: ev.fields.failedReason || null });
        else if (ev.event === 'stalled') close('stalled', ev.at);
        else if (ev.event === 'waiting' && ev.fields.prev === 'active') close('retried', ev.at);
        else if (ev.event === 'delayed') close('retried', ev.at, { retryAt: Number(ev.fields.delay) || null });
        else if (TERMINAL.has(ev.event)) close(ev.event, ev.at);
    }
    if (open) {
        open.outcome = job.state === 'active' ? 'running' : 'unknown';
        open.endedAt = null;
        open.durationMs = null;
        attempts.push(open);
    }

    const stacks = Array.isArray(job.stacktrace) ? job.stacktrace.filter(Boolean) : [];
    const source = attempts.length > 0 ? 'events' : 'stacktrace';

    if (attempts.length === 0) {
        // Stream trimmed or never written: one attempt per stored stack. Only
        // failed attempts leave a stack, so this undercounts successes.
        stacks.forEach((stack, i) => {
            attempts.push({
                number: i + 1, startedAt: null, endedAt: null, durationMs: null,
                outcome: 'failed', reason: stackMessage(stack), stack,
            });
        });
        const last = attempts[attempts.length - 1];
        if (last && job.failedReason && job.state === 'failed') last.reason = job.failedReason;
        return { attempts, source };
    }

    let s = stacks.length - 1;
    for (let i = attempts.length - 1; i >= 0 && s >= 0; i--) {
        const a = attempts[i];
        if (a.outcome !== 'failed' && a.outcome !== 'retried') continue;
        a.stack = stacks[s];
        if (!a.reason) a.reason = stackMessage(stacks[s]);
        s -= 1;
    }
    return { attempts, source };
}

// Merge job-hash timestamps with stream events into one ordered list. The
// hash fields are added only when the stream has no event for them (trimmed
// stream, or a queue whose events are disabled).
export function buildTimeline(job, events) {
    const items = events.map((ev) => ({ at: ev.at, event: ev.event, fields: ev.fields, source: 'events' }));
    const has = (name) => events.some((ev) => ev.event === name);

    if (job.timestamp && !has('added')) {
        items.push({ at: job.timestamp, event: 'added', fields: {}, source: 'job' });
    }
    if (job.processedOn && !has('active')) {
        items.push({ at: job.processedOn, event: 'active', fields: {}, source: 'job' });
    }
    if (job.finishedOn && !has('completed') && !has('failed')) {
        const event = job.state === 'failed' || job.failedReason ? 'failed' : 'completed';
        items.push({ at: job.finishedOn, event, fields: {}, source: 'job' });
    }

    items.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    return items;
}

// Fields we strip when re-adding a job as a copy: they tie the copy to the
// original's identity, flow, schedule or dedupe window.
const NON_COPY_OPTS = ['jobId', 'parent', 'repeat', 'repeatJobKey', 'deduplication', 'debounce',
    'prevMillis', 'timestamp', 'telemetry'];

export function copyableOpts(opts) {
    const out = { ...(opts || {}) };
    for (const key of NON_COPY_OPTS) delete out[key];
    return out;
}
