// Saved job history against a real Redis: real BullMQ jobs and events, the
// real recorder and SQLite. Uses REDIS_TEST_URL (default
// redis://127.0.0.1:6379/15) under a random key prefix that is deleted
// afterwards. Skipped without Redis.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import Redis from 'ioredis';
import { Queue, Worker } from 'bullmq';

process.env.DB_PATH = join(tmpdir(), `bullmq-dashboard-history-${process.pid}.db`);
const { default: db } = await import('../config/database.js');
const { default: connectionManager } = await import('../services/ConnectionManager.js');
const { default: jobHistory } = await import('../services/JobHistory.js');
const { normalizeProfile } = await import('../services/queue/profiles.js');

const redisUrl = process.env.REDIS_TEST_URL || 'redis://127.0.0.1:6379/15';
const parsed = new URL(redisUrl);
const target = { host: parsed.hostname, port: Number(parsed.port) || 6379, db: Number(parsed.pathname.slice(1)) || 0 };
const prefix = `histtest${randomBytes(4).toString('hex')}`;
const queueName = 'invoices';
const { profile } = normalizeProfile({ columns: ['tenant', 'customer.plan'], historyDays: 7 });

let redis;
let available = false;
let connection;
let queue;

const runWorker = async (expected, handler) => {
    const worker = new Worker(queueName, handler, { connection: target, prefix });
    await new Promise((resolve) => {
        let seen = 0;
        const tick = () => { seen += 1; if (seen === expected) resolve(); };
        worker.on('failed', tick);
        worker.on('completed', tick);
    });
    await worker.close();
};

before(async () => {
    redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
    redis.on('error', () => {});
    try { await redis.connect(); await redis.ping(); available = true; } catch { return; }
    const id = Number(db.prepare('INSERT INTO connections (name, host, port, database, key_prefix) VALUES (?, ?, ?, ?, ?)')
        .run('test redis', target.host, target.port, target.db, prefix).lastInsertRowid);
    connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(id);
    db.prepare('INSERT INTO queue_profiles (connection_id, queue_name, profile) VALUES (?, ?, ?)')
        .run(id, queueName, JSON.stringify(profile));
    queue = new Queue(queueName, { connection: target, prefix });
});

after(async () => {
    await queue?.close();
    if (available) {
        let cursor = '0';
        do {
            const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 1000);
            cursor = next;
            if (keys.length) await redis.del(...keys);
        } while (cursor !== '0');
    }
    redis?.disconnect();
    await connectionManager.closeAll?.();
    db.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(process.env.DB_PATH + suffix, { force: true });
});

const since = 0;
const byValue = (rows) => Object.fromEntries(rows.map((r) => [String(r.value), r]));

test('history: a job Redis removes on complete keeps its row and its fields', async (t) => {
    if (!available) return t.skip('Redis not reachable');

    // Waiting jobs are read while they still exist...
    await queue.add('send-invoice', { tenant: 'acme', customer: { plan: 'pro' } }, { removeOnComplete: true });
    await queue.add('send-invoice', { tenant: 'acme', customer: { plan: 'free' } }, { removeOnComplete: true });
    await queue.add('send-invoice', { tenant: 'globex', customer: { plan: 'pro' } }, { removeOnComplete: true, attempts: 1 });
    const first = await jobHistory.collectQueue(connection, queueName, profile);
    assert.equal(first.jobs, 3);
    assert.deepEqual(jobHistory.listJobs(connection.id, queueName).map((j) => j.status), ['waiting', 'waiting', 'waiting']);

    // ...then they run, and Redis deletes the two that complete.
    await runWorker(3, async (job) => {
        if (job.data.tenant === 'globex') throw new Error('Card declined for buyer7781@example.com, invoice 7781');
        return { sent: true };
    });
    assert.equal(await redis.exists(`${prefix}:${queueName}:1`), 0, 'Redis removed the completed job');
    await jobHistory.collectQueue(connection, queueName, profile);

    const { rows, totals } = jobHistory.breakdown(connection.id, queueName, 'tenant', { since });
    assert.equal(totals.total, 3);
    assert.equal(totals.unread, 0);
    const tenants = byValue(rows);
    assert.deepEqual([tenants.acme.total, tenants.acme.completed, tenants.acme.failed], [2, 2, 0]);
    assert.deepEqual([tenants.globex.total, tenants.globex.completed, tenants.globex.failed], [1, 0, 1]);
    assert.equal(rows[0].value, 'acme', 'biggest first');

    const plans = byValue(jobHistory.breakdown(connection.id, queueName, 'customer.plan', { since }).rows);
    assert.equal(plans.pro.total, 2);
    assert.equal(plans.free.total, 1);
    assert.equal(byValue(jobHistory.breakdown(connection.id, queueName, '@name', { since }).rows)['send-invoice'].total, 3);

    const failed = jobHistory.listJobs(connection.id, queueName, { field: 'tenant', hasValue: true, value: 'globex' });
    assert.equal(failed.length, 1);
    assert.equal(failed[0].status, 'failed');
    assert.equal(failed[0].reason, 'Card declined for <email>, invoice <n>', 'e-mails and ids are not saved');
    assert.deepEqual(failed[0].fields, { tenant: 'globex', 'customer.plan': 'pro' });
    assert.ok(failed[0].finishedAt >= failed[0].startedAt);
});

test('history: reading again saves nothing twice', async (t) => {
    if (!available) return t.skip('Redis not reachable');
    const again = await jobHistory.collectQueue(connection, queueName, profile);
    assert.deepEqual(again, { read: 0, jobs: 0 });
    assert.equal(jobHistory.status(connection.id, queueName).savedJobs, 3);
});

test('history: a job that vanished before it was read is counted, with no value', async (t) => {
    if (!available) return t.skip('Redis not reachable');
    await queue.add('send-invoice', { tenant: 'initech' }, { removeOnComplete: true });
    await runWorker(1, async () => ({ sent: true }));
    await jobHistory.collectQueue(connection, queueName, profile);

    const status = jobHistory.status(connection.id, queueName);
    assert.equal(status.savedJobs, 4);
    assert.equal(status.unreadJobs, 1);
    const { rows, totals } = jobHistory.breakdown(connection.id, queueName, 'tenant', { since });
    assert.equal(totals.unread, 1);
    const blank = rows.find((r) => r.value === null);
    assert.deepEqual([blank.total, blank.completed], [1, 1]);
    const missing = jobHistory.listJobs(connection.id, queueName, { field: 'tenant', hasValue: true, value: null });
    assert.equal(missing.length, 1);
    assert.equal(missing[0].fields, null);
    assert.equal(missing[0].name, 'send-invoice', 'the name still comes from the event');
});

test('history: a failed job that was missed gets its fields when the failure arrives', async (t) => {
    if (!available) return t.skip('Redis not reachable');
    // Added and failed before the recorder looked: the "added" batch finds
    // the job, so force the miss by recording it with no fields first.
    const job = await queue.add('send-invoice', { tenant: 'soylent', customer: { plan: 'pro' } }, { attempts: 1 });
    db.prepare(`INSERT INTO job_history (connection_id, queue_name, job_id, name, fields, status, seen_at)
                VALUES (?, ?, ?, 'send-invoice', NULL, 'active', ?)`).run(connection.id, queueName, job.id, Date.now());
    const cursor = db.prepare('SELECT last_id FROM job_history_cursors WHERE connection_id = ? AND queue_name = ?').get(connection.id, queueName);
    const [[lastId]] = await redis.xrevrange(`${prefix}:${queueName}:events`, '+', '-', 'COUNT', 1);
    db.prepare('UPDATE job_history_cursors SET last_id = ? WHERE connection_id = ? AND queue_name = ?').run(lastId, connection.id, queueName);
    assert.ok(cursor);
    await runWorker(1, async () => { throw new Error('Card declined'); });
    await jobHistory.collectQueue(connection, queueName, profile);
    const [row] = jobHistory.listJobs(connection.id, queueName, { field: 'tenant', hasValue: true, value: 'soylent' });
    assert.equal(row.status, 'failed');
    assert.deepEqual(row.fields, { tenant: 'soylent', 'customer.plan': 'pro' });
    await job.remove();
    db.prepare('DELETE FROM job_history WHERE connection_id = ? AND queue_name = ? AND job_id = ?').run(connection.id, queueName, job.id);
});

test('history: a retried job ends with its latest result', async (t) => {
    if (!available) return t.skip('Redis not reachable');
    const [failedRow] = jobHistory.listJobs(connection.id, queueName, { status: 'failed' });
    const job = await queue.getJob(failedRow.jobId);
    await job.retry('failed');
    await runWorker(1, async () => ({ sent: true }));
    await jobHistory.collectQueue(connection, queueName, profile);
    const [row] = jobHistory.listJobs(connection.id, queueName, { field: 'tenant', hasValue: true, value: 'globex' });
    assert.equal(row.status, 'completed');
    assert.equal(row.reason, null);
    assert.equal(row.attempts, 2);
});

test('history: an open row whose job is gone from Redis is marked gone', async (t) => {
    if (!available) return t.skip('Redis not reachable');
    const job = await queue.add('send-invoice', { tenant: 'hooli' });
    await jobHistory.collectQueue(connection, queueName, profile);
    await job.remove();
    // Nothing happens while the row is young...
    await jobHistory.collectQueue(connection, queueName, profile);
    assert.equal(jobHistory.listJobs(connection.id, queueName, { field: 'tenant', hasValue: true, value: 'hooli' })[0].status, 'waiting');
    // ...and it is checked once it has been open for a while.
    await jobHistory.collectQueue(connection, queueName, profile, Date.now() + 11 * 60 * 1000);
    assert.equal(jobHistory.listJobs(connection.id, queueName, { field: 'tenant', hasValue: true, value: 'hooli' })[0].status, 'gone');
});

test('history: old rows are deleted, and clearing keeps the reading position', async (t) => {
    if (!available) return t.skip('Redis not reachable');
    const before = jobHistory.status(connection.id, queueName).savedJobs;
    jobHistory.prune(connection.id, queueName, 7, Date.now() + 6 * 24 * 60 * 60 * 1000);
    assert.equal(jobHistory.status(connection.id, queueName).savedJobs, before, 'inside the 7 days');
    jobHistory.prune(connection.id, queueName, 7, Date.now() + 8 * 24 * 60 * 60 * 1000);
    assert.equal(jobHistory.status(connection.id, queueName).savedJobs, 0);

    await queue.add('send-invoice', { tenant: 'acme' });
    await jobHistory.collectQueue(connection, queueName, profile);
    assert.equal(jobHistory.clear(connection.id, queueName), 1);
    const again = await jobHistory.collectQueue(connection, queueName, profile);
    assert.equal(again.read, 0, 'old events are not read in again');
});

test('history: tick only records queues that have it turned on', async (t) => {
    if (!available) return t.skip('Redis not reachable');
    const other = new Queue('untracked', { connection: target, prefix });
    await other.add('x', { tenant: 'acme' });
    await other.close();
    await queue.add('send-invoice', { tenant: 'acme' });
    await jobHistory.tick();
    assert.equal(jobHistory.status(connection.id, queueName).savedJobs, 1);
    assert.equal(jobHistory.status(connection.id, 'untracked').savedJobs, 0);
});

test('history: the live reader saves the fields of jobs that Redis removes right after', async (t) => {
    if (!available) return t.skip('Redis not reachable');
    const name = 'live';
    db.prepare('INSERT INTO queue_profiles (connection_id, queue_name, profile) VALUES (?, ?, ?)')
        .run(connection.id, name, JSON.stringify(profile));
    const live = new Queue(name, { connection: target, prefix });
    jobHistory.ensureFollowers();
    try {
        // Give the reader a moment to block on the stream, then run 40 short jobs.
        await new Promise((resolve) => { setTimeout(resolve, 300); });
        const worker = new Worker(name, async () => {
            await new Promise((resolve) => { setTimeout(resolve, 20); });
            return { sent: true };
        }, { connection: target, prefix, concurrency: 5 });
        const done = new Promise((resolve) => {
            let seen = 0;
            worker.on('completed', () => { seen += 1; if (seen === 40) resolve(); });
        });
        for (let i = 0; i < 40; i += 1) {
            await live.add('send-invoice', { tenant: i % 4 === 0 ? 'globex' : 'acme' }, { removeOnComplete: true });
        }
        await done;
        await worker.close();
        assert.equal((await redis.keys(`${prefix}:${name}:[0-9]*`)).length, 0, 'Redis kept none of the jobs');
        // The last events arrive within one blocking read.
        for (let i = 0; i < 40 && jobHistory.breakdown(connection.id, name, 'tenant', { since }).totals.completed < 40; i += 1) {
            await new Promise((resolve) => { setTimeout(resolve, 100); });
        }
        const { rows, totals } = jobHistory.breakdown(connection.id, name, 'tenant', { since });
        assert.equal(totals.completed, 40);
        assert.equal(totals.unread, 0, 'every job was read before it was removed');
        const tenants = byValue(rows);
        assert.equal(tenants.acme.total, 30);
        assert.equal(tenants.globex.total, 10);
    } finally {
        jobHistory.stop();
        await live.close();
    }
});
