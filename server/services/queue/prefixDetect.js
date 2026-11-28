// Find which key prefixes hold BullMQ queues on a Redis server, so a user who
// connects to an app that uses `new Queue(name, { prefix: 'myapp' })` is told
// what to enter instead of seeing an empty dashboard. No database import:
// groupMetaKeys is pure and scanPrefixes only needs a Redis client.

// Every BullMQ queue owns `<prefix>:<queue>:meta`. A prefix can in theory
// contain ":" but almost never does (the common custom ones are "myapp" and
// "{myapp}" for Redis Cluster hash tags), so the prefix is taken to be the
// part before the first colon. A prefix with a colon can still be typed in.
export function groupMetaKeys(keys, { maxQueueSamples = 5 } = {}) {
    const byPrefix = new Map();
    for (const key of keys) {
        if (typeof key !== 'string' || !key.endsWith(':meta')) continue;
        const firstColon = key.indexOf(':');
        const body = key.slice(firstColon + 1, -':meta'.length);
        if (firstColon <= 0 || body === '') continue;

        const prefix = key.slice(0, firstColon);
        const entry = byPrefix.get(prefix) || { prefix, queues: 0, sampleQueues: [] };
        entry.queues += 1;
        if (entry.sampleQueues.length < maxQueueSamples) entry.sampleQueues.push(body);
        byPrefix.set(prefix, entry);
    }
    return [...byPrefix.values()].sort((a, b) => b.queues - a.queues || a.prefix.localeCompare(b.prefix));
}

// Bounded SCAN: stops at `maxIterations` or `budgetMs`, whichever is first,
// and says so (`partial`) rather than stalling a "Test connection" click on a
// keyspace with millions of keys.
export async function scanPrefixes(redis, { count = 5000, maxIterations = 200, budgetMs = 5000 } = {}) {
    const deadline = Date.now() + budgetMs;
    const metaKeys = new Set();
    let cursor = '0';
    let iterations = 0;
    let partial = false;

    do {
        const [next, keys] = await redis.scan(cursor, 'MATCH', '*:meta', 'COUNT', count);
        cursor = next;
        iterations += 1;
        for (const key of keys) metaKeys.add(key);
        if (cursor !== '0' && (iterations >= maxIterations || Date.now() > deadline)) {
            partial = true;
            break;
        }
    } while (cursor !== '0');

    // Any app can own a key ending in ":meta". Check one sample per prefix for
    // the `version` field BullMQ writes ("bullmq:5.78.1") so unrelated keys
    // aren't offered as queue prefixes.
    const prefixes = groupMetaKeys([...metaKeys]);
    if (prefixes.length > 0) {
        const pipeline = redis.pipeline();
        for (const p of prefixes) pipeline.hget(`${p.prefix}:${p.sampleQueues[0]}:meta`, 'version');
        const results = await pipeline.exec();
        prefixes.forEach((p, i) => {
            const [err, version] = results[i] || [];
            // WRONGTYPE (not a hash) or no version field: not a BullMQ queue.
            p.version = !err && typeof version === 'string' ? version : null;
            p.bullmq = Boolean(p.version && p.version.startsWith('bullmq'));
        });
    }

    return { prefixes, partial };
}
