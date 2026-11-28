// Second line of defence for read-only connections: the QueueManager methods
// that change Redis refuse to run when the connection row says read_only,
// whoever calls them (routes, scripts, future code that forgets the policy).

export const REDIS_WRITE_METHODS = [
    'retryJobAnyState', 'removeJobWithOptions', 'changeJobDelay', 'updateJobData', 'duplicateJob',
    'promoteJob', 'pauseQueue', 'resumeQueue', 'cleanQueue', 'emptyQueue',
    'bulkJobAction', 'retryAllFailed',
    'setQueueLimits', 'clearRateLimitWindow', 'removeScheduler', 'releaseDedupKey',
];

export function assertWritable(config) {
    if (config && Number(config.read_only) === 1) {
        throw Object.assign(new Error('This connection is read-only: changes to its Redis are disabled'), { status: 403 });
    }
}

// Wrap the listed methods on a prototype. All of them take (connectionId,
// queueName, config, ...); the config argument is found by position.
export function guardWrites(proto) {
    for (const name of REDIS_WRITE_METHODS) {
        const original = proto[name];
        if (typeof original !== 'function') throw new Error(`guardWrites: no method "${name}"`);
        // Async like the methods it wraps, so a refusal is a rejection.
        proto[name] = async function guarded(...args) {
            assertWritable(args[2]);
            return original.apply(this, args);
        };
    }
}
