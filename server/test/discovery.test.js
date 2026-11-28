// Queue-list caching: concurrent callers share one scan (forced or not), and
// the last list survives a restart via SQLite. The scan itself is stubbed, so
// this needs no Redis; it uses a throwaway SQLite file.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';

process.env.DB_PATH = join(tmpdir(), `bullmq-dashboard-discovery-${process.pid}.db`);
const { default: db } = await import('../config/database.js');
const { QueueManager } = await import('../services/QueueManager.js');

after(() => {
    db.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(process.env.DB_PATH + suffix, { force: true });
});

const connectionId = Number(
    db.prepare("INSERT INTO connections (name, host, port) VALUES ('t', '127.0.0.1', 6379)").run().lastInsertRowid
);
const config = { id: connectionId, host: '127.0.0.1', port: 6379, key_prefix: null };

// A QueueManager whose scan is a controllable, counted promise.
function stubbed(names = ['a', 'b']) {
    const qm = new QueueManager();
    qm.scans = 0;
    const pending = [];
    // Releases every scan started so far, so a regression that starts extra
    // scans fails an assertion instead of leaving a promise hanging.
    qm.release = () => pending.splice(0).forEach((resolve) => resolve(names));
    qm.scanQueues = () => {
        qm.scans += 1;
        return new Promise((resolve) => pending.push(resolve));
    };
    return qm;
}
const tick = () => new Promise((r) => setImmediate(r));

test('concurrent callers share one scan, even when one is forced', { timeout: 5000 }, async () => {
    db.prepare('DELETE FROM queue_list_cache').run();
    const qm = stubbed();
    const page = qm.listQueues(connectionId, config);
    const sampler = qm.listQueues(connectionId, config, { force: true });
    const another = qm.listQueues(connectionId, config);
    await tick();
    assert.equal(qm.scans, 1);
    qm.release();
    assert.deepEqual(await Promise.all([page, sampler, another]), [['a', 'b'], ['a', 'b'], ['a', 'b']]);
});

test('a restart serves the saved list at once and refreshes in the background', { timeout: 5000 }, async () => {
    db.prepare('DELETE FROM queue_list_cache').run();
    const first = stubbed(['a', 'b']);
    const p = first.listQueues(connectionId, config);
    await tick();
    first.release();
    await p;

    // "Restart": new process state, list only in SQLite.
    const second = stubbed(['a', 'b', 'c']);
    // Age the saved list past the TTL so a refresh is due.
    db.prepare('UPDATE queue_list_cache SET scanned_at = scanned_at - 3600000').run();
    assert.deepEqual(await second.listQueues(connectionId, config), ['a', 'b']);
    await tick();
    assert.equal(second.scans, 1, 'stale list triggers one background scan');
    // While that scan runs, callers keep getting the saved list, no new scan.
    assert.deepEqual(await second.listQueues(connectionId, config), ['a', 'b']);
    assert.equal(second.scans, 1);
    second.release();
    await tick();
    assert.deepEqual(await second.listQueues(connectionId, config), ['a', 'b', 'c']);
    assert.equal(second.scans, 1, 'fresh list is served from memory');

    // A forced call still waits for a real scan.
    const forced = second.listQueues(connectionId, config, { force: true });
    await tick();
    assert.equal(second.scans, 2);
    second.release();
    assert.deepEqual(await forced, ['a', 'b', 'c']);
});

test('a saved list from another prefix is never served', { timeout: 5000 }, async () => {
    db.prepare('DELETE FROM queue_list_cache').run();
    const first = stubbed(['bull-queue']);
    const p = first.listQueues(connectionId, config);
    await tick();
    first.release();
    await p;

    const second = stubbed(['acme-queue']);
    const pending = second.listQueues(connectionId, { ...config, key_prefix: 'acme' });
    await tick();
    assert.equal(second.scans, 1, 'no usable saved list, so it must scan');
    second.release();
    assert.deepEqual(await pending, ['acme-queue']);
    assert.equal(db.prepare('SELECT key_prefix FROM queue_list_cache WHERE connection_id = ?').get(connectionId).key_prefix, 'acme');
});
