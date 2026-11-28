// Metrics history, SLO evaluation and the Prometheus page, against a throwaway
// SQLite file with hand-written snapshots. No Redis needed.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';

process.env.DB_PATH = join(tmpdir(), `bullmq-dashboard-observability-${process.pid}.db`);
delete process.env.METRICS_TOKEN;
const { default: db } = await import('../config/database.js');
const { default: metricsService, rollupRecentHours } = await import('../services/MetricsService.js');
const { default: sloService } = await import('../services/SloService.js');
const exporter = await import('../services/PrometheusExporter.js');

after(() => {
    db.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(process.env.DB_PATH + suffix, { force: true });
});

const HOUR = 3600000;
const connectionId = Number(db.prepare("INSERT INTO connections (name, host, port) VALUES ('Prod \"eu\"', '127.0.0.1', 6379)").run().lastInsertRowid);
const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

const insert = db.prepare(`INSERT INTO queue_snapshots
    (connection_id, queue_name, captured_at, waiting, active, delayed, prioritized, failed, completed, backlog,
     processed_per_min, added_per_min, failed_per_min, avg_duration_ms, workers, paused, duration_p95_ms, wait_p95_ms, wait_avg_ms)
    VALUES (?, ?, ?, ?, 1, 0, 0, 2, 100, ?, ?, ?, ?, 50, ?, 0, 120, ?, ?)`);

// Two hours of per-minute samples for "emails"; the wait p95 is bad for the
// last `badMinutes` minutes.
function seed(now, badMinutes) {
    db.prepare('DELETE FROM queue_snapshots').run();
    for (let i = 119; i >= 0; i--) {
        const bad = i < badMinutes;
        insert.run(connectionId, 'emails', now - i * 60000, 10, 11, 20, 18, 2, 3, bad ? 90000 : 2000, 1000);
    }
}

test('rollups and history: raw for short ranges, hourly for long ones', () => {
    const now = Math.floor(Date.now() / HOUR) * HOUR + 30 * 60000; // half past the hour
    seed(now, 0);
    rollupRecentHours(now);
    const hours = db.prepare('SELECT * FROM queue_metrics_hourly WHERE connection_id = ? ORDER BY hour').all(connectionId);
    // Samples span the previous hour and the current one; rollup covers both.
    assert.deepEqual(hours.map((h) => h.samples), [60, 31]);
    assert.equal(hours[0].processed_per_min, 20);
    assert.equal(hours[0].duration_p95_ms, 120);

    const raw = metricsService.getQueueMetrics(connectionId, 'emails', { hours: 2 });
    assert.equal(raw.source, 'raw');
    assert.ok(raw.points.length > 50);
    assert.equal(raw.points[0].failureRatePct, 10);
    assert.equal(raw.points[0].waitP95Ms, 2000);

    const long = metricsService.getQueueMetrics(connectionId, 'emails', { hours: 720 });
    assert.equal(long.source, 'hourly');
    assert.equal(long.points.reduce((a, p) => a + p.samples, 0), 91);
});

test('SLO rules: state, transitions and notifications', async () => {
    const notified = [];
    const original = sloService.notify;
    sloService.notify = async (rule, conn, queue, from, result) => { notified.push([queue, from, result.status]); return { sent: 1, error: null }; };
    try {
        const now = Date.now();
        const id = db.prepare(`INSERT INTO slo_rules (connection_id, queue_name, name, metric, threshold, objective, window_hours, enabled, notify_slack, created_at, updated_at)
            VALUES (?, 'emails', 'Emails go out fast', 'wait_p95_ms', 30000, 90, 1, 1, 1, ?, ?)`).run(connectionId, now, now).lastInsertRowid;
        const rule = db.prepare('SELECT * FROM slo_rules WHERE id = ?').get(id);

        seed(now, 0);
        await sloService.evaluateConnection(connection, now);
        // 3 of the 61 samples in the hour bad: 0.49 of the budget.
        seed(now, 3);
        await sloService.evaluateConnection(connection, now);
        seed(now, 5);
        const [atRisk] = await sloService.evaluateRule(rule, connection, now);
        assert.equal(atRisk.status, 'at-risk');
        seed(now, 30);
        await sloService.evaluateRule(rule, connection, now);
        seed(now, 0);
        await sloService.evaluateRule(rule, connection, now);

        assert.deepEqual(notified, [['emails', 'ok', 'at-risk'], ['emails', 'at-risk', 'breached'], ['emails', 'breached', 'ok']]);
        const overview = sloService.getOverview(connectionId);
        assert.equal(overview.rules[0].states[0].status, 'ok');
        assert.deepEqual(overview.events.map((e) => e.to), ['ok', 'breached', 'at-risk', 'ok']);
        assert.ok(overview.events.slice(0, 3).every((e) => e.notified === 1));

        // With the real notify and no channel configured, nothing counts as sent.
        sloService.notify = original;
        const quiet = await original.call(sloService, rule, connection, 'emails', 'ok', { status: 'breached', attainedPct: 1, budgetUsed: 2, burnRate1h: null, current: null });
        assert.deepEqual(quiet, { sent: 0, error: null });
        assert.match(overview.rules[0].description, /p95 wait before processing ≤ 30000 ms for 90% of the last 1h/);

        // A "*" rule covers every sampled queue.
        db.prepare(`INSERT INTO slo_rules (connection_id, queue_name, name, metric, threshold, objective, window_hours, enabled, notify_slack, created_at, updated_at)
            VALUES (?, '*', 'All queues', 'failure_rate_pct', 5, 99, 1, 1, 0, ?, ?)`).run(connectionId, now, now);
        insert.run(connectionId, 'reports', now, 0, 1, 1, 0, 1, 0, 5, 5);
        await sloService.evaluateConnection(connection, now);
        const all = sloService.getOverview(connectionId).rules[1].states;
        assert.deepEqual(all.map((s) => [s.queueName, s.status]).sort(), [['emails', 'breached'], ['reports', 'no-data']]);
    } finally {
        sloService.notify = original;
    }
});

test('Prometheus endpoint: token handling and page content', () => {
    assert.equal(exporter.checkToken(undefined), 'disabled');
    const token = exporter.rotateToken();
    assert.match(token, /^bmd_/);
    assert.equal(exporter.checkToken(`Bearer ${token}`), 'ok');
    assert.equal(exporter.checkToken('Bearer wrong'), 'unauthorized');
    assert.equal(exporter.checkToken(undefined), 'unauthorized');
    // Only the hash is stored.
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM app_settings').all()).includes(token));
    const rotated = exporter.rotateToken();
    assert.equal(exporter.checkToken(`Bearer ${token}`), 'unauthorized');
    assert.equal(exporter.checkToken(`Bearer ${rotated}`), 'ok');

    process.env.METRICS_TOKEN = 'from-env';
    assert.equal(exporter.checkToken('Bearer from-env'), 'ok');
    delete process.env.METRICS_TOKEN;

    const page = exporter.buildMetrics();
    const label = `connection="Prod \\"eu\\"",connection_id="${connectionId}",queue="emails"`;
    assert.ok(page.includes(`bullmq_queue_jobs{${label},state="waiting"} 10`), page);
    assert.ok(page.includes(`bullmq_queue_job_duration_p95_seconds{${label}} 0.12`));
    assert.ok(page.includes('# TYPE bullmq_slo_error_budget_used_ratio gauge'));
    assert.ok(/bullmq_slo_status\{[^}]*slo="Emails go out fast"[^}]*status="ok"\} 1/.test(page));

    assert.equal(exporter.disableToken(), true);
    assert.equal(exporter.checkToken(`Bearer ${rotated}`), 'disabled');
});

test('throughput history: rates averaged over sampler passes', () => {
    db.prepare('DELETE FROM queue_snapshots').run();
    const now = Date.now();
    // 20 passes a minute apart. "busy" appears in all of them, "bursty" in 5.
    for (let i = 0; i < 20; i++) {
        insert.run(connectionId, 'busy', now - i * 60000, 0, 0, 30, 33, 1, 1, 500, 600);
        if (i < 5) insert.run(connectionId, 'bursty', now - i * 60000, 0, 0, 8, 8, 0, 1, 500, 600);
    }
    const h = metricsService.getThroughputHistory(connectionId, 3600000, now);
    assert.equal(h.passes, 20);
    assert.equal(h.coverageMs, 20 * 60000);
    assert.equal(h.byQueue.get('busy').processed_sum, 600);
    assert.equal(h.byQueue.get('bursty').processed_sum, 40);   // averaged over 20 passes -> 2/min
    assert.equal(h.byQueue.get('busy').duration_p95_max, 120);
    assert.equal(metricsService.getThroughputHistory(connectionId, 60000, now - 3 * 3600000).passes, 0);
});
