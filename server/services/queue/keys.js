// Redis key layout and job-hash parsing for BullMQ. Pure: no Redis client,
// no database, so tests can import it directly.

// Job states backed by a Redis sorted set (score = timestamp) vs. a list.
export const ZSET_STATES = new Set(['completed', 'failed', 'delayed', 'prioritized', 'waiting-children']);

// BullMQ's default key prefix. Apps can pass `prefix` to Queue/Worker, which
// moves every key to `<prefix>:<queue>:...`; each connection stores its own.
export const DEFAULT_PREFIX = 'bull';

export function queueKey(queueName, suffix, prefix = DEFAULT_PREFIX) {
    return `${prefix}:${queueName}:${suffix}`;
}

// The prefix a connection row asks for, or BullMQ's default when unset.
export function resolvePrefix(config) {
    const value = typeof config?.key_prefix === 'string' ? config.key_prefix.trim() : '';
    return value || DEFAULT_PREFIX;
}

// A prefix is used verbatim in keys and in SCAN MATCH patterns. Reject what
// could never be a real BullMQ prefix rather than guess what it meant.
// Returns an error message, or null when valid. Empty means "use the default".
export function validatePrefix(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string') return 'Key prefix must be text';
    if (value !== value.trim()) return 'Key prefix must not start or end with spaces';
    if (value.length > 100) return 'Key prefix must be 100 characters or fewer';
    if (/\s/.test(value)) return 'Key prefix must not contain spaces';
    if (/[*?[\]\\]/.test(value)) return 'Key prefix must not contain * ? [ ] or \\';
    if (value.endsWith(':')) return 'Leave off the trailing ":" (use "myapp", not "myapp:")';
    return null;
}

// Escape a literal for use inside a Redis glob (SCAN MATCH). validatePrefix
// already rejects these characters; this keeps discovery safe regardless.
export function escapeGlob(value) {
    return value.replace(/[*?[\]\\]/g, '\\$&');
}

// Escape a literal for use inside a RegExp.
export function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// "bullmq:5.78.1" -> { library: 'bullmq', version: '5.78.1', major: 5 }.
// BullMQ writes this to <prefix>:<queue>:meta. Missing means a queue created
// by a very old BullMQ (or not by BullMQ at all).
export function parseLibraryVersion(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const [library, version = ''] = raw.split(':');
    const major = parseInt(version, 10);
    return { raw, library, version, major: Number.isNaN(major) ? null : major };
}

// Lowest BullMQ major whose key layout this dashboard reads correctly
// (prioritized zset, events stream fields, `atm` attempts alias).
export const MIN_SUPPORTED_MAJOR = 4;

export function stateSuffix(state) {
    return state === 'waiting' ? 'wait' : state;
}

export function isZsetState(state) {
    return ZSET_STATES.has(state);
}

// Turn a raw job hash (HGETALL) into the shape the API returns.
export function parseJobHash(id, hash, queueName) {
    if (!hash || Object.keys(hash).length === 0) return null;

    const parse = (value, fallback) => {
        if (value === undefined || value === null || value === '') return fallback;
        try {
            return JSON.parse(value);
        } catch {
            return value;
        }
    };
    const num = (value) => {
        if (value === undefined || value === null || value === '') return null;
        const parsed = parseInt(value, 10);
        return Number.isNaN(parsed) ? null : parsed;
    };

    const job = {
        id,
        name: hash.name,
        data: parse(hash.data, {}),
        progress: parse(hash.progress, 0),
        returnvalue: parse(hash.returnvalue, null),
        attemptsMade: num(hash.attemptsMade ?? hash.atm) || 0,
        failedReason: hash.failedReason || null,
        stacktrace: parse(hash.stacktrace, []),
        timestamp: num(hash.timestamp),
        finishedOn: num(hash.finishedOn),
        processedOn: num(hash.processedOn),
        delay: num(hash.delay) || 0,
    };

    if (queueName) job.queueName = queueName;
    return job;
}
