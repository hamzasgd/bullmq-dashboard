// Integration tests that need a real Redis:
//   - the in-Redis field-extract Lua script and its plain-HGET fallback must
//     read the same values (including @name / @data and a custom prefix)
//   - the dashboard works end to end against BullMQ queues that use a custom
//     key prefix: discovery, counts, versions, jobs, workers, actions,
//     prefix detection, profile detection and the duplicate scan
//
// Uses REDIS_TEST_URL (default redis://127.0.0.1:6379/15). Every key lives
// under a random prefix / queue name and only those keys are deleted
// afterwards, so it never touches other data. Skipped when Redis is unreachable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import Redis from 'ioredis';
import { Queue, Worker, FlowProducer } from 'bullmq';

// diagnostics.js pulls in ConnectionManager -> the SQLite config DB. Point it
// at a throwaway file so the test never opens data/config.db.
process.env.DB_PATH = join(tmpdir(), `bullmq-dashboard-test-${process.pid}.db`);
const { diagnosticMethods } = await import('../services/queue/diagnostics.js');
const { queueKey } = await import('../services/queue/keys.js');
const { scanPrefixes } = await import('../services/queue/prefixDetect.js');
const { QueueManager } = await import('../services/QueueManager.js');
const { default: connectionManager } = await import('../services/ConnectionManager.js');

const url = process.env.REDIS_TEST_URL || 'redis://127.0.0.1:6379/15';
const parsedUrl = new URL(url);
const tag = randomBytes(4).toString('hex');
const queueName = `__dashboard_test_${tag}__`;
const customPrefix = `dashtest${tag}`;
let redis;
let available = false;

before(async () => {
    redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
    redis.on('error', () => {});
    try {
        await redis.connect();
        await redis.ping();
        available = true;
    } catch {
        available = false;
    }
});

after(async () => {
    if (!redis) return;
    if (available) {
        for (const pattern of [`bull:${queueName}:*`, `${customPrefix}:*`]) {
            let cursor = '0';
            do {
                const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
                cursor = next;
                if (keys.length) await redis.del(...keys);
            } while (cursor !== '0');
        }
    }
    redis.disconnect();
    await connectionManager.closeAll?.();
    for (const suffix of ['', '-wal', '-shm']) rmSync(process.env.DB_PATH + suffix, { force: true });
});

const jobs = {
    plain: { webhookId: 'hook-1', webhookTopic: 'orders/updated', payload: { id: 6123456789012 } },
    numbers: { webhookId: 42, webhookTopic: 'orders/create', payload: { id: 10.5 } },
    booleans: { webhookId: true, webhookTopic: false, payload: { id: 0 } },
    // Objects/arrays/null/empty strings read as missing.
    nonScalar: { webhookId: { nested: 1 }, webhookTopic: ['a'], payload: { id: null } },
    empty: { webhookId: '', payload: {} },
    deep: { webhookId: 'x', webhookTopic: 't', payload: { id: { deeper: 'not-a-scalar' } } },
    // Same payload as `plain`: must share its @data hash.
    plainCopy: { webhookId: 'hook-1', webhookTopic: 'orders/updated', payload: { id: 6123456789012 } },
};

async function seed(prefix) {
    const pipeline = redis.pipeline();
    for (const [id, data] of Object.entries(jobs)) {
        pipeline.hset(queueKey(queueName, id, prefix), 'data', JSON.stringify(data), 'name', `name-${id}`);
    }
    pipeline.hset(queueKey(queueName, 'badJson', prefix), 'data', '{not json', 'name', 'bad');
    pipeline.hset(queueKey(queueName, 'noName', prefix), 'data', '{"webhookId":"n"}');
    await pipeline.exec();
}

const refs = [...Object.keys(jobs), 'badJson', 'noName', 'missingJob'].map((id) => ({ id, state: 'waiting' }));
const sha1 = (value) => createHash('sha1').update(value).digest('hex');

for (const prefix of ['bull', customPrefix]) {
    test(`field-extract Lua script and HGET fallback agree (prefix "${prefix}")`, async (t) => {
        if (!available) return t.skip(`Redis not reachable at ${url}`);
        await seed(prefix);

        for (const paths of [['webhookId', 'payload.id', 'webhookTopic'], ['@data', '@name', 'webhookId']]) {
            const viaScript = { fieldScriptSupported: true };
            const viaFallback = { fieldScriptSupported: false };
            const scripted = await diagnosticMethods.extractJobFields.call(viaScript, redis, queueName, refs, paths, { prefix });
            const fallback = await diagnosticMethods.extractJobFields.call(viaFallback, redis, queueName, refs, paths, { prefix });

            // The script must actually have run (not silently degraded).
            assert.equal(viaScript.fieldScriptSupported, true);

            // The script returns a row for every key (blank when missing); the
            // fallback drops jobs that don't exist. Every existing job matches.
            const existing = (rows) => rows.filter((r) => r.id !== 'missingJob');
            assert.deepEqual(existing(scripted.rows), existing(fallback.rows), `paths ${paths}`);
            assert.deepEqual(fallback.rows.map((r) => r.id).sort(), refs.map((r) => r.id).filter((id) => id !== 'missingJob').sort());
            assert.equal(scripted.budgetHit, false);
        }

        const pick = async (paths) => {
            const { rows } = await diagnosticMethods.extractJobFields.call(
                { fieldScriptSupported: true }, redis, queueName, refs, paths, { prefix });
            return Object.fromEntries(rows.map((r) => [r.id, r]));
        };

        const byId = await pick(['webhookId', 'payload.id', 'webhookTopic']);
        assert.deepEqual(byId.plain, { id: 'plain', state: 'waiting', dedup: 'hook-1', entity: '6123456789012', topic: 'orders/updated' });
        assert.deepEqual(byId.numbers, { id: 'numbers', state: 'waiting', dedup: '42', entity: '10.5', topic: 'orders/create' });
        assert.deepEqual(byId.booleans, { id: 'booleans', state: 'waiting', dedup: 'true', entity: '0', topic: 'false' });
        assert.deepEqual(byId.nonScalar, { id: 'nonScalar', state: 'waiting', dedup: null, entity: null, topic: null });
        assert.deepEqual(byId.empty, { id: 'empty', state: 'waiting', dedup: null, entity: null, topic: null });
        assert.deepEqual(byId.deep, { id: 'deep', state: 'waiting', dedup: 'x', entity: null, topic: 't' });
        assert.deepEqual(byId.badJson, { id: 'badJson', state: 'waiting', dedup: null, entity: null, topic: null });

        const special = await pick(['@data', '@name', 'webhookId']);
        assert.equal(special.plain.dedup, sha1(JSON.stringify(jobs.plain)));
        assert.equal(special.plain.dedup, special.plainCopy.dedup);
        assert.notEqual(special.plain.dedup, special.numbers.dedup);
        assert.equal(special.plain.entity, 'name-plain');
        // Unparseable data: @data/@name still read, data paths are missing.
        assert.deepEqual(special.badJson, { id: 'badJson', state: 'waiting', dedup: sha1('{not json'), entity: 'bad', topic: null });
        assert.equal(special.noName.entity, null);
        assert.deepEqual(special.missingJob, { id: 'missingJob', state: 'waiting', dedup: null, entity: null, topic: null });
    });
}

test('extractJobFields stops at the deadline and reports it', async (t) => {
    if (!available) return t.skip(`Redis not reachable at ${url}`);
    await seed('bull');
    const result = await diagnosticMethods.extractJobFields.call(
        { fieldScriptSupported: true }, redis, queueName, refs, ['webhookId', '', ''], { deadline: Date.now() - 1 }
    );
    assert.equal(result.budgetHit, true);
    assert.deepEqual(result.rows, []);
});

test('custom key prefix works end to end with real BullMQ queues', async (t) => {
    if (!available) return t.skip(`Redis not reachable at ${url}`);

    const connection = { host: parsedUrl.hostname, port: Number(parsedUrl.port) || 6379, db: Number(parsedUrl.pathname.slice(1)) || 0 };
    const name = `orders-${tag}`;
    const appQueue = new Queue(name, { connection, prefix: customPrefix });
    // Two identical payloads (a duplicate under the generic @data profile),
    // one distinct, and one delayed.
    await appQueue.add('charge', { userId: 7, amount: 10 });
    await appQueue.add('charge', { userId: 7, amount: 10 });
    await appQueue.add('refund', { userId: 8, amount: 5 });
    await appQueue.add('later', { userId: 9 }, { delay: 60_000 });
    // A paused-free worker that never picks anything up: it only has to be
    // attached so CLIENT LIST shows it under the custom prefix.
    const worker = new Worker(name, async () => {}, { connection, prefix: customPrefix, name: 'probe', autorun: false });
    await worker.waitUntilReady();
    // A named connection only appears once the worker's blocking client exists.
    const blockingClient = await worker.blockingConnection.client;
    await blockingClient.client('SETNAME', `${customPrefix}:${Buffer.from(name).toString('base64')}:w:probe`);

    const qm = new QueueManager();
    const connectionId = 900000 + Math.floor(Math.random() * 99999);
    const config = { host: connection.host, port: connection.port, database: connection.db, key_prefix: customPrefix };
    const defaultConfig = { ...config, key_prefix: null };

    try {
        // Discovery: visible under its prefix, invisible under the default.
        assert.ok((await qm.listQueues(connectionId, config, { force: true })).includes(name));
        assert.ok(!(await qm.listQueues(connectionId + 1, defaultConfig, { force: true })).includes(name));

        const counts = (await qm.getQueueCountsBulk(connectionId, config, [name]))[name];
        assert.equal(counts.waiting, 3);
        assert.equal(counts.delayed, 1);
        assert.match(counts.version, /^bullmq:\d+\./);
        assert.equal(counts.supported, true);

        const waiting = await qm.getJobs(connectionId, name, config, 'waiting', 0, 10);
        assert.deepEqual(waiting.map((j) => j.name).sort(), ['charge', 'charge', 'refund']);
        assert.equal((await qm.getJobs(connectionId, name, config, 'waiting', 0, 10, 'refund')).length, 1);
        assert.equal((await qm.getJobsByStateAcrossQueues(connectionId, config, 'delayed', 10))
            .filter((j) => j.queueName === name).length, 1);

        const found = await qm.findJobById(connectionId, config, waiting[0].id);
        assert.ok(found.matches.some((m) => m.queueName === name && m.state === 'waiting'));

        const workers = await qm.getWorkers(connectionId, config);
        assert.equal(workers.byQueue[name]?.workers.length, 1);
        assert.equal(workers.byQueue[name].workers[0].workerName, 'probe');

        // Actions go through BullMQ's Queue, which must use the same prefix.
        const delayed = await qm.getJobs(connectionId, name, config, 'delayed', 0, 10);
        await qm.promoteJob(connectionId, name, config, delayed[0].id);
        assert.equal((await qm.getQueueCountsBulk(connectionId, config, [name]))[name].waiting, 4);

        // Prefix detection finds it, and verifies it is BullMQ.
        const detected = await scanPrefixes(redis);
        const mine = detected.prefixes.find((p) => p.prefix === customPrefix);
        assert.equal(mine?.queues, 1);
        assert.equal(mine.bullmq, true);

        // Generic profile: auto-detected, and the identical payloads group.
        const preset = await qm.detectQueuePreset(connectionId, name, config);
        assert.equal(preset.preset, 'generic');
        const analysis = await qm.getDuplicateAnalysis(connectionId, name, config);
        assert.equal(analysis.sampled, 4);
        assert.equal(analysis.duplicateDeliveries.count, 1);
        assert.equal(analysis.duplicateDeliveries.groups[0].count, 2);
        assert.deepEqual(analysis.topics, { charge: 2, refund: 1, later: 1 });

        // Entity grouping + payload diff with a custom profile.
        const profile = { ...analysis.profile, preset: 'custom', entityField: 'userId', significantFields: ['amount'] };
        const byUser = await qm.getDuplicateAnalysis(connectionId, name, config, { profile });
        const user7 = byUser.multiEventEntities.groups.find((g) => g.key === '7');
        assert.equal(user7.count, 2);
        const diff = await qm.getJobPayloadDiff(connectionId, name, config, user7.jobIds, { profile });
        assert.equal(diff.matched, 2);
        assert.equal(diff.entityId, '7');
        assert.equal(diff.changedTransitions, 0);
        assert.equal(diff.significantTransitions, 0);

        // Emptying under the custom prefix really drains it.
        await qm.emptyQueue(connectionId, name, config);
        assert.equal((await qm.getQueueCountsBulk(connectionId, config, [name]))[name].waiting, 0);
    } finally {
        await worker.close();
        await appQueue.close();
        await qm.closeAll();
        await connectionManager.closeConnection(connectionId);
        await connectionManager.closeConnection(connectionId + 1);
    }
});

test('job inspector: timeline, attempts, logs, flow and actions on real jobs', async (t) => {
    if (!available) return t.skip(`Redis not reachable at ${url}`);

    const connection = { host: parsedUrl.hostname, port: Number(parsedUrl.port) || 6379, db: Number(parsedUrl.pathname.slice(1)) || 0 };
    const name = `inspect-${tag}`;
    const childName = `inspect-child-${tag}`;
    const opts = { connection, prefix: customPrefix };
    const appQueue = new Queue(name, opts);
    const flows = new FlowProducer(opts);

    // Fails twice (logging each time), succeeds on the third attempt.
    const worker = new Worker(name, async (job) => {
        await job.log(`attempt ${job.attemptsMade + 1}`);
        if (job.name === 'flaky' && job.attemptsMade < 2) throw new Error(`flaky failure ${job.attemptsMade + 1}`);
        if (job.name === 'broken') throw new Error('always broken');
        return { ok: true };
    }, opts);
    const childWorker = new Worker(childName, async (job) => {
        if (job.data.fail) throw new Error('child failed');
        return job.data.n * 2;
    }, opts);

    const qm = new QueueManager();
    const connectionId = 900000 + Math.floor(Math.random() * 99999);
    const config = { host: connection.host, port: connection.port, database: connection.db, key_prefix: customPrefix };
    const until = async (check, ms = 8000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
            if (await check()) return;
            await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error('timed out waiting');
    };

    try {
        const flaky = await appQueue.add('flaky', { x: 1 }, { attempts: 3 });
        const broken = await appQueue.add('broken', { x: 2 }, { attempts: 2 });
        await until(async () => ['completed'].includes(await flaky.getState()) && (await broken.getState()) === 'failed');

        const inspected = await qm.inspectJob(connectionId, name, config, flaky.id);
        assert.equal(inspected.job.state, 'completed');
        assert.equal(inspected.attemptsSource, 'events');
        assert.deepEqual(inspected.attempts.map((a) => a.outcome), ['retried', 'retried', 'completed']);
        assert.deepEqual(inspected.attempts.map((a) => a.reason), ['Error: flaky failure 1', 'Error: flaky failure 2', null]);
        assert.equal(inspected.events.truncated, false);
        const events = inspected.timeline.map((i) => i.event);
        assert.equal(events[0], 'added');
        assert.equal(events.filter((e) => e === 'active').length, 3);
        assert.equal(events.at(-1), 'completed');
        assert.equal(inspected.job.logCount, 3);
        assert.equal(inspected.job.lock.held, false);

        const logs = await qm.getJobLogs(connectionId, name, config, flaky.id, { start: 0, end: 1, tail: true });
        assert.deepEqual(logs, { logs: ['attempt 2', 'attempt 3'], count: 3, start: 1 });

        const failed = await qm.inspectJob(connectionId, name, config, broken.id);
        assert.deepEqual(failed.attempts.map((a) => a.outcome), ['retried', 'failed']);
        assert.equal(failed.attempts[1].reason, 'always broken');
        assert.ok(failed.timeline.some((i) => i.event === 'retries-exhausted'));

        // Actions: retry a failed job (and refuse a waiting one), edit, copy, reschedule.
        await worker.pause();
        assert.equal((await qm.retryJobAnyState(connectionId, name, config, broken.id)).from, 'failed');
        await assert.rejects(qm.retryJobAnyState(connectionId, name, config, broken.id), { status: 409 });
        await qm.updateJobData(connectionId, name, config, broken.id, { x: 3 });
        assert.deepEqual((await appQueue.getJob(broken.id)).data, { x: 3 });
        const copy = await qm.duplicateJob(connectionId, name, config, flaky.id);
        assert.notEqual(copy.id, flaky.id);
        assert.deepEqual((await appQueue.getJob(copy.id)).data, { x: 1 });
        const later = await appQueue.add('later', {}, { delay: 3_600_000 });
        await qm.changeJobDelay(connectionId, name, config, later.id, 120_000);
        const moved = await appQueue.getJob(later.id);
        assert.ok(moved.delay === 120_000);
        // Due counts from the reschedule, not from creation.
        const { job: rescheduled } = await qm.inspectJob(connectionId, name, config, later.id);
        assert.ok(Math.abs(rescheduled.dueAt - (Date.now() + 120_000)) < 5000, `dueAt ${rescheduled.dueAt}`);
        await assert.rejects(qm.changeJobDelay(connectionId, name, config, flaky.id, 1000), { status: 409 });
        await assert.rejects(qm.inspectJob(connectionId, name, config, 'no-such-job'), { status: 404 });
        await worker.resume();

        // A flow: parent in `name`, children in another queue.
        const tree = await flows.add({
            name: 'parent', queueName: name, data: {},
            children: [
                { name: 'c1', queueName: childName, data: { n: 1 } },
                { name: 'c2', queueName: childName, data: { n: 2 } },
                { name: 'c3', queueName: childName, data: { fail: true }, opts: { ignoreDependencyOnFailure: true } },
            ],
        });
        await until(async () => (await tree.job.getState()) === 'completed');

        const parentFlow = await qm.getJobFlow(connectionId, name, config, tree.job.id);
        assert.equal(parentFlow.isFlow, true);
        assert.deepEqual(parentFlow.counts, { completed: 2, pending: 0, ignored: 1, failed: 0, total: 3 });
        assert.deepEqual(parentFlow.children.filter((c) => c.status === 'completed').map((c) => c.value).sort(), [2, 4]);
        const ignored = parentFlow.children.find((c) => c.status === 'ignored');
        assert.equal(ignored.name, 'c3');
        assert.equal(ignored.reason, 'child failed');
        assert.ok(parentFlow.children.every((c) => c.queueName === childName && c.sameConnection));

        const childId = tree.children[0].job.id;
        const childFlow = await qm.getJobFlow(connectionId, childName, config, childId);
        assert.equal(childFlow.ancestors.length, 1);
        assert.equal(childFlow.ancestors[0].queueName, name);
        assert.equal(childFlow.ancestors[0].id, tree.job.id);
        assert.equal(childFlow.ancestors[0].finished, true);
        assert.equal(childFlow.counts.total, 0);
    } finally {
        await worker.close();
        await childWorker.close();
        await flows.close();
        await appQueue.close();
        await qm.closeAll();
        await connectionManager.closeConnection(connectionId);
    }
});

test('queue debug tools: health, schedulers, dedup, trends and payload search', async (t) => {
    if (!available) return t.skip(`Redis not reachable at ${url}`);

    const connection = { host: parsedUrl.hostname, port: Number(parsedUrl.port) || 6379, db: Number(parsedUrl.pathname.slice(1)) || 0 };
    const name = `debug-${tag}`;
    const opts = { connection, prefix: customPrefix };
    const appQueue = new Queue(name, opts);
    const qm = new QueueManager();
    const connectionId = 900000 + Math.floor(Math.random() * 99999);
    const config = { host: connection.host, port: connection.port, database: connection.db, key_prefix: customPrefix };
    const k = (suffix) => queueKey(name, suffix, customPrefix);

    try {
        // Failures with two causes, then completions, via a real worker.
        const worker = new Worker(name, async (job) => {
            if (job.data.fail) throw new Error(job.data.fail);
            return 'ok';
        }, opts);
        await appQueue.addBulk([
            { name: 'a', data: { fail: 'timeout after 3000ms', user: { id: 1 } } },
            { name: 'a', data: { fail: 'timeout after 4000ms', user: { id: 2 } } },
            { name: 'b', data: { fail: 'card declined', user: { id: 7 } } },
            { name: 'c', data: { user: { id: 7, email: 'Seven@Example.test' }, total: 50 } },
            { name: 'c', data: { user: { id: 8 }, total: 5 } },
        ]);
        const end = Date.now() + 8000;
        while (Date.now() < end) {
            const c = await appQueue.getJobCounts('completed', 'failed');
            if (c.completed === 2 && c.failed === 3) break;
            await new Promise((r) => setTimeout(r, 50));
        }
        await worker.close();

        const trends = await qm.getFailureTrends(connectionId, name, config, { windowMs: 3600000, buckets: 6 });
        assert.equal(trends.total, 3);
        assert.deepEqual(trends.causes.map((c) => [c.key, c.count]), [['timeout after <n>ms', 2], ['card declined', 1]]);
        assert.equal(trends.completed.reduce((a, b) => a + b, 0), 2);

        // Payload search runs in Redis on one field.
        const byUser = await qm.searchJobPayloads(connectionId, name, config, { states: ['completed', 'failed'], path: 'user.id', op: 'eq', value: '7' });
        assert.deepEqual(byUser.matches.map((m) => m.name).sort(), ['b', 'c']);
        assert.equal(byUser.scanned, 5);
        const bigOrders = await qm.searchJobPayloads(connectionId, name, config, { states: ['completed'], path: 'total', op: 'gt', value: '10' });
        assert.deepEqual(bigOrders.matches.map((m) => m.value), ['50']);
        const email = await qm.searchJobPayloads(connectionId, name, config, { states: ['completed'], path: 'user.email', op: 'contains', value: 'seven@' });
        assert.equal(email.matches.length, 1);
        const noEmail = await qm.searchJobPayloads(connectionId, name, config, { states: ['completed', 'failed'], path: 'user.email', op: 'missing' });
        assert.equal(noEmail.matches.length, 4);

        // Health: no workers, a job that is "active" without a lock, paused, limits.
        await redis.hset(k('ghost'), 'name', 'ghost', 'data', '{}', 'processedOn', String(Date.now() - 60000), 'timestamp', String(Date.now()));
        await redis.lpush(k('active'), 'ghost');
        await appQueue.add('waiting-one', {});
        await qm.setQueueLimits(connectionId, name, config, { concurrency: 2, rateLimit: { max: 10, durationMs: 1000 } });
        await appQueue.pause();
        const health = await qm.getQueueHealth(connectionId, name, config);
        assert.equal(health.paused, true);
        assert.equal(health.concurrency, 2);
        assert.deepEqual(health.rateLimit, { max: 10, durationMs: 1000 });
        assert.deepEqual(health.activeJobs.map((j) => [j.id, j.status]), [['ghost', 'no-lock']]);
        const codes = health.findings.map((f) => f.code);
        assert.ok(codes.includes('paused'));
        assert.ok(codes.includes('lockless-active'));
        await appQueue.resume();
        await qm.setQueueLimits(connectionId, name, config, { concurrency: null, rateLimit: null });
        const cleared = await qm.getQueueHealth(connectionId, name, config);
        assert.equal(cleared.concurrency, null);
        assert.equal(cleared.rateLimit, null);
        await redis.lrem(k('active'), 0, 'ghost');

        // Schedulers: one healthy, one whose next job vanished.
        await appQueue.upsertJobScheduler('every-hour', { every: 3600000 }, { name: 'tick', data: { x: 1 } });
        await appQueue.upsertJobScheduler('broken', { every: 3600000 }, { name: 'tock' });
        const before = await qm.getSchedulers(connectionId, name, config);
        const broken = before.schedulers.find((s) => s.key === 'broken');
        await redis.zrem(k('delayed'), broken.nextJobId);
        await redis.del(k(broken.nextJobId));
        const sched = await qm.getSchedulers(connectionId, name, config);
        assert.equal(sched.total, 2);
        assert.deepEqual(Object.fromEntries(sched.schedulers.map((s) => [s.key, s.status])), { 'every-hour': 'scheduled', broken: 'missing' });
        await qm.removeScheduler(connectionId, name, config, 'broken');
        assert.equal((await qm.getSchedulers(connectionId, name, config)).total, 1);
        await assert.rejects(qm.removeScheduler(connectionId, name, config, 'nope'), { status: 404 });

        // Dedup: a live key that dropped an add, and an orphan without TTL.
        await appQueue.pause();
        await appQueue.add('d', {}, { deduplication: { id: 'order-1' } });
        await appQueue.add('d', {}, { deduplication: { id: 'order-1' } });
        await redis.set(k('de:order-2'), 'job-that-is-gone');
        const dedup = await qm.getDedupKeys(connectionId, name, config);
        const byId = Object.fromEntries(dedup.keys.map((d) => [d.dedupId, d]));
        assert.equal(byId['order-1'].status, 'active');
        assert.equal(byId['order-1'].droppedRecently, 1);
        assert.equal(byId['order-2'].status, 'orphan');
        assert.equal(dedup.keys[0].dedupId, 'order-2', 'orphans sort first');
        // The scan is shared for a minute: a new key shows only on refresh.
        await redis.set(k('de:order-3'), 'x');
        assert.equal((await qm.getDedupKeys(connectionId, name, config)).keys.some((d) => d.dedupId === 'order-3'), false);
        assert.equal((await qm.getDedupKeys(connectionId, name, config, { force: true })).keys.some((d) => d.dedupId === 'order-3'), true);
        await redis.del(k('de:order-3'));
        await qm.releaseDedupKey(connectionId, name, config, 'order-2');
        assert.equal(await redis.exists(k('de:order-2')), 0);
        await assert.rejects(qm.releaseDedupKey(connectionId, name, config, 'order-2'), { status: 404 });
    } finally {
        await appQueue.close();
        await qm.closeAll();
        await connectionManager.closeConnection(connectionId);
    }
});

test('looking at a queue never rewrites its meta hash', async (t) => {
    if (!available) return t.skip(`Redis not reachable at ${url}`);
    const connection = { host: parsedUrl.hostname, port: Number(parsedUrl.port) || 6379, db: Number(parsedUrl.pathname.slice(1)) || 0 };
    const name = `meta-${tag}`;
    const app = new Queue(name, { connection, prefix: customPrefix, streams: { events: { maxLen: 500 } } });
    await app.add('x', {});
    // Pretend the app runs another BullMQ version.
    await redis.hset(queueKey(name, 'meta', customPrefix), 'version', 'bullmq:4.0.0');
    const before = await redis.hgetall(queueKey(name, 'meta', customPrefix));

    const qm = new QueueManager();
    const connectionId = 900000 + Math.floor(Math.random() * 99999);
    const config = { host: connection.host, port: connection.port, database: connection.db, key_prefix: customPrefix };
    try {
        const [job] = await qm.getJobs(connectionId, name, config, 'waiting', 0, 0);
        await qm.inspectJob(connectionId, name, config, job.id);
        await qm.getSchedulers(connectionId, name, config);
        await new Promise((r) => setTimeout(r, 200)); // the constructor's write was async
        assert.deepEqual(await redis.hgetall(queueKey(name, 'meta', customPrefix)), before);
        assert.equal(before['opts.maxLenEvents'], '500');
    } finally {
        await app.close();
        await qm.closeAll();
        await connectionManager.closeConnection(connectionId);
    }
});

test('health: a queue blocked behind one stuck job says so, and stops saying so once it moves', async (t) => {
    if (!available) return t.skip(`Redis not reachable at ${url}`);
    const connection = { host: parsedUrl.hostname, port: Number(parsedUrl.port) || 6379, db: Number(parsedUrl.pathname.slice(1)) || 0 };
    const name = `blocked-${tag}`;
    const qm = new QueueManager();
    const connectionId = 900000 + Math.floor(Math.random() * 99999);
    const config = { host: connection.host, port: connection.port, database: connection.db, key_prefix: customPrefix };
    const k = (suffix) => queueKey(name, suffix, customPrefix);
    const now = Date.now();
    try {
        // Jobs here normally take 200 ms: three finished ten minutes ago.
        for (const id of ['d1', 'd2', 'd3']) {
            const finished = now - 10 * 60000;
            await redis.hset(k(id), 'name', 'resize', 'data', '{}', 'timestamp', String(finished - 300), 'processedOn', String(finished - 200), 'finishedOn', String(finished));
            await redis.zadd(k('completed'), finished, id);
        }
        // One job has been running for five minutes and still holds its lock...
        await redis.hset(k('stuck'), 'name', 'resize', 'data', '{}', 'timestamp', String(now - 5 * 60000), 'processedOn', String(now - 5 * 60000));
        await redis.lpush(k('active'), 'stuck');
        await redis.set(k('stuck:lock'), 'token', 'PX', 30000);
        // ...and two more wait behind it.
        for (const id of ['w1', 'w2']) {
            await redis.hset(k(id), 'name', 'resize', 'data', '{}', 'timestamp', String(now));
            await redis.rpush(k('wait'), id);
        }

        const health = await qm.getQueueHealth(connectionId, name, config);
        assert.deepEqual(health.activeJobs.map((j) => [j.id, j.status]), [['stuck', 'locked']], 'every older check sees a healthy job');
        assert.equal(health.blocked.jobId, 'stuck');
        assert.equal(health.blocked.waiting, 2);
        const finding = health.findings.find((f) => f.code === 'blocked');
        assert.equal(finding.level, 'error');
        assert.match(finding.text, /^Blocked: 2 job\(s\) wait behind job stuck, which has been running for 5m/);
        assert.ok(!health.findings.some((f) => f.code === 'ok'), 'a blocked queue is never reported as fine');

        // Nothing waiting: a long job on its own blocks nobody.
        await redis.del(k('wait'));
        const alone = await qm.getQueueHealth(connectionId, name, config);
        assert.equal(alone.blocked, null);
        assert.ok(!alone.findings.some((f) => f.code === 'blocked'));
    } finally {
        await qm.closeAll();
        await connectionManager.closeConnection(connectionId);
    }
});

test('retry advice: a real UnrecoverableError is recognised in failure causes and in the job inspector', async (t) => {
    if (!available) return t.skip(`Redis not reachable at ${url}`);
    const { UnrecoverableError } = await import('bullmq');
    const connection = { host: parsedUrl.hostname, port: Number(parsedUrl.port) || 6379, db: Number(parsedUrl.pathname.slice(1)) || 0 };
    const name = `advice-${tag}`;
    const opts = { connection, prefix: customPrefix };
    const appQueue = new Queue(name, opts);
    const qm = new QueueManager();
    const connectionId = 900000 + Math.floor(Math.random() * 99999);
    const config = { host: connection.host, port: connection.port, database: connection.db, key_prefix: customPrefix };
    let worker;
    try {
        // Three attempts allowed. One job gives up at once, one burns all three on a timeout.
        const permanent = await appQueue.add('sync', { kind: 'permanent' }, { attempts: 3 });
        const flaky = await appQueue.add('sync', { kind: 'flaky' }, { attempts: 3 });
        const opaque = await appQueue.add('sync', { kind: 'opaque' }, { attempts: 1 });
        worker = new Worker(name, async (job) => {
            if (job.data.kind === 'permanent') throw new UnrecoverableError('The shop hides this order; refusing to guess');
            if (job.data.kind === 'flaky') throw new Error('Upstream timeout after 30000 ms');
            throw new Error('Mailbox is full');
        }, opts);
        await new Promise((resolve) => {
            const check = async () => ((await appQueue.getFailedCount()) === 3 ? resolve() : setTimeout(check, 50));
            check();
        });

        const { groups } = await qm.getFailureGroups(connectionId, name, config);
        const by = Object.fromEntries(groups.map((g) => [g.message, g]));
        assert.equal(by['The shop hides this order; refusing to guess'].retry.basis, 'marked-permanent');
        assert.equal(by['The shop hides this order; refusing to guess'].stoppedEarly, 1);
        assert.equal(by['Upstream timeout after 30000 ms'].retry.verdict, 'may-help');
        assert.equal(by['Upstream timeout after 30000 ms'].usedAllRetries, 1);
        assert.equal(by['Mailbox is full'].retry, null, 'no evidence, no label');

        assert.equal((await qm.inspectJob(connectionId, name, config, permanent.id)).retry.basis, 'marked-permanent');
        assert.equal((await qm.inspectJob(connectionId, name, config, flaky.id)).retry.basis, 'transient');
        assert.equal((await qm.inspectJob(connectionId, name, config, opaque.id)).retry, null);
    } finally {
        await worker?.close();
        await appQueue.close();
        await qm.closeAll();
        await connectionManager.closeConnection(connectionId);
    }
});

test('scheduler reader matches BullMQ getJobSchedulers (new and legacy)', async (t) => {
    if (!available) return t.skip(`Redis not reachable at ${url}`);
    const connection = { host: parsedUrl.hostname, port: Number(parsedUrl.port) || 6379, db: Number(parsedUrl.pathname.slice(1)) || 0 };
    const name = `sched-${tag}`;
    const app = new Queue(name, { connection, prefix: customPrefix });
    const qm = new QueueManager();
    const connectionId = 900000 + Math.floor(Math.random() * 99999);
    const config = { host: connection.host, port: connection.port, database: connection.db, key_prefix: customPrefix };
    try {
        await app.upsertJobScheduler('hourly', { every: 3600000 }, { name: 'tick', data: { a: 1 } });
        await app.upsertJobScheduler('nightly', { pattern: '0 2 * * *', tz: 'Europe/Berlin' }, { name: 'report' });
        // Legacy repeatable job (repeat option on add).
        await app.add('legacy', {}, { repeat: { pattern: '*/5 * * * *' } });

        const theirs = (await app.getJobSchedulers(0, -1, true)).filter(Boolean);
        const ours = await qm.getSchedulers(connectionId, name, config);
        assert.equal(ours.total, theirs.length);
        const pick = (s) => [s.key, s.name, s.next, s.pattern || null, s.every || null, s.tz || null];
        assert.deepEqual(ours.schedulers.map(pick), theirs.map(pick));
        assert.deepEqual(ours.schedulers.find((s) => s.key === 'hourly').template.data, { a: 1 });
    } finally {
        await app.close();
        await qm.closeAll();
        await connectionManager.closeConnection(connectionId);
    }
});
