// Will retrying this failed job help? Pure.
//
// A retry runs the same code on the same job data. It helps when the failure
// came from outside and has passed (a timeout, a rate limit); it repeats the
// failure when the job itself is the problem (bad data, a missing record, a
// code error) or when the worker said so by throwing UnrecoverableError.
// The dashboard cannot know for certain, so the wording says what the evidence
// is, and "unknown" (null) is a normal answer.

// What BullMQ leaves behind when a worker throws UnrecoverableError: the stack
// starts with the error's name, and the job fails with attempts to spare.
const UNRECOVERABLE_NAME = /^\s*UnrecoverableError\b/;

const PERMANENT = new RegExp([
    'not found', 'does not exist', "doesn'?t exist", 'no such', 'no longer exists', '\\b404\\b',
    '\\binvalid\\b', 'validation', 'malformed', 'unprocessable', '\\b422\\b', '\\b400\\b', 'bad request',
    'unauthori[sz]ed', 'forbidden', '\\b401\\b', '\\b403\\b', 'permission denied', 'access denied', 'not allowed', 'not permitted',
    'is required', 'is missing', 'missing (a )?(required|variable|field|parameter|argument)',
    'cannot read propert', 'is not a function', 'is not defined', 'is not iterable', 'unexpected token',
    '\\b(Type|Reference|Syntax|Range)Error\\b',
    'duplicate (key|entry)', 'already exists', 'unique constraint', 'unsupported', 'not supported',
].join('|'), 'i');

const TRANSIENT = new RegExp([
    'time[d ]?\\s?out', 'timeout', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'EHOSTUNREACH',
    'socket hang up', 'network', '\\b429\\b', 'rate.?limit', 'too many requests', 'throttl',
    '\\b50[234]\\b', 'bad gateway', 'service unavailable', 'temporar', 'try again', 'retry (after|later)',
    'deadlock', 'lock wait', 'connection (was )?(closed|lost|reset|refused|terminated)', 'overloaded',
].join('|'), 'i');

export const RETRY_TEXT = {
    'marked-permanent': 'The worker marked this failure as permanent and skipped its remaining retries. '
        + 'A retry runs the same code on the same data, so it fails the same way unless the cause outside the job has been fixed.',
    'error-kind': 'This kind of error (not found, invalid, not allowed, or a code error) usually repeats on a retry, '
        + 'because the job data and the code are the same. Fix the cause first.',
    'retried-already': 'These jobs already used every automatic retry and failed the same way each time.',
    transient: 'This looks temporary (a timeout, a connection problem or a rate limit). '
        + 'A retry may succeed once the other side is answering again.',
};

/**
 * @param {object} input
 * @param {string|null} input.reason        the failure message
 * @param {string|null} [input.stack]       a stack trace of the failure, if kept
 * @param {number} [input.total]            jobs this advice covers (1 for a single job)
 * @param {number} [input.stoppedEarly]     of those, failed with automatic retries to spare
 * @param {number} [input.usedAllRetries]   of those, allowed more than one attempt and used them all
 * @returns {{ verdict: 'unlikely'|'may-help', basis: string, text: string } | null}
 */
export function retryAdvice({ reason, stack = null, total = 1, stoppedEarly = 0, usedAllRetries = 0 } = {}) {
    const advice = (verdict, basis) => ({ verdict, basis, text: RETRY_TEXT[basis] });
    const count = Math.max(1, total);

    // The worker's own word beats any guess from the wording.
    if ((typeof stack === 'string' && UNRECOVERABLE_NAME.test(stack)) || stoppedEarly / count >= 0.5) {
        return advice('unlikely', 'marked-permanent');
    }

    const message = String(reason || '');
    const permanent = PERMANENT.test(message);
    const transient = TRANSIENT.test(message);
    if (permanent && !transient) return advice('unlikely', 'error-kind');
    if (usedAllRetries / count >= 0.5 && !transient) return advice('unlikely', 'retried-already');
    if (transient && !permanent) return advice('may-help', 'transient');
    return null;
}

// First line of a stored stack trace (BullMQ keeps an array, newest last).
export function latestStack(stacktrace) {
    if (Array.isArray(stacktrace)) return stacktrace.length ? String(stacktrace[stacktrace.length - 1]) : null;
    if (typeof stacktrace !== 'string' || !stacktrace) return null;
    try { return latestStack(JSON.parse(stacktrace)); } catch { return stacktrace; }
}

// How a single failed job spent its attempts: { stoppedEarly, usedAllRetries } as 0/1.
export function attemptUse(attemptsMade, maxAttempts) {
    const made = Number(attemptsMade) || 0;
    const max = Number(maxAttempts) || 1;
    return { stoppedEarly: max > 1 && made < max ? 1 : 0, usedAllRetries: max > 1 && made >= max ? 1 : 0 };
}
