import db from '../config/database.js';
import queueManager from './QueueManager.js';
import alertService from './AlertService.js';
import sloService from './SloService.js';
import { recentWaitWindow } from './queue/stats.js';

const SAMPLE_INTERVAL_MS = 60 * 1000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
// Hourly rollups outlive the raw samples, for 30/90-day views.
const HOURLY_RETENTION_MS = (Number(process.env.METRICS_HOURLY_RETENTION_DAYS) || 90) * 24 * HOUR_MS;
// Throughput window per sample. Kept short so each sample describes "now"
// rather than smearing across the previous quarter hour.
const SAMPLE_WINDOW_MS = 5 * 60 * 1000;

const insertSnapshot = db.prepare(`
    INSERT INTO queue_snapshots (
        connection_id, queue_name, captured_at,
        waiting, active, delayed, prioritized, failed, completed,
        backlog, processed_per_min, added_per_min, failed_per_min,
        avg_duration_ms, workers, paused,
        duration_p95_ms, wait_p95_ms, wait_avg_ms
    ) VALUES (
        @connection_id, @queue_name, @captured_at,
        @waiting, @active, @delayed, @prioritized, @failed, @completed,
        @backlog, @processed_per_min, @added_per_min, @failed_per_min,
        @avg_duration_ms, @workers, @paused,
        @duration_p95_ms, @wait_p95_ms, @wait_avg_ms
    )
`);

const insertMany = db.transaction((rows) => {
    for (const row of rows) insertSnapshot.run(row);
});

const pruneStmt = db.prepare('DELETE FROM queue_snapshots WHERE captured_at < ?');
const pruneHourlyStmt = db.prepare('DELETE FROM queue_metrics_hourly WHERE hour < ?');

// Re-aggregate the raw samples of recent hours into one row per queue per
// hour. Runs every pass over the last two hours, so the current hour stays
// current and the previous one is finalised. p95 columns keep the hour's worst
// per-minute p95 (a true hourly p95 would need the raw durations).
const rollupStmt = db.prepare(`
    INSERT INTO queue_metrics_hourly (
        connection_id, queue_name, hour, samples,
        backlog_avg, backlog_max, processed_per_min, added_per_min, failed_per_min,
        duration_avg_ms, duration_p95_ms, wait_avg_ms, wait_p95_ms, workers_min, workers_avg
    )
    SELECT
        connection_id, queue_name, (captured_at / ${HOUR_MS}) * ${HOUR_MS} AS hour, COUNT(*),
        AVG(backlog), MAX(backlog), AVG(processed_per_min), AVG(added_per_min), AVG(failed_per_min),
        AVG(avg_duration_ms), MAX(duration_p95_ms), AVG(wait_avg_ms), MAX(wait_p95_ms), MIN(workers), AVG(workers)
    FROM queue_snapshots
    WHERE captured_at >= ?
    GROUP BY connection_id, queue_name, hour
    ON CONFLICT (connection_id, queue_name, hour) DO UPDATE SET
        samples = excluded.samples,
        backlog_avg = excluded.backlog_avg,
        backlog_max = excluded.backlog_max,
        processed_per_min = excluded.processed_per_min,
        added_per_min = excluded.added_per_min,
        failed_per_min = excluded.failed_per_min,
        duration_avg_ms = excluded.duration_avg_ms,
        duration_p95_ms = excluded.duration_p95_ms,
        wait_avg_ms = excluded.wait_avg_ms,
        wait_p95_ms = excluded.wait_p95_ms,
        workers_min = excluded.workers_min,
        workers_avg = excluded.workers_avg
`);

export function rollupRecentHours(now = Date.now()) {
    const from = Math.floor(now / HOUR_MS) * HOUR_MS - HOUR_MS;
    return rollupStmt.run(from).changes;
}

/**
 * Samples every connection's queues on a timer, stores the result in SQLite and
 * hands each sample to the alert service for rule evaluation. One Redis pass per
 * minute serves both history and alerting.
 */
class MetricsService {
    constructor() {
        this.interval = null;
        this.running = false;
        // connectionId -> { at, ok, queues | error }, for /metrics freshness.
        this.lastSample = new Map();
        // connection id -> capturedAt of the last sample that was stored.
        this.lastStoredAt = new Map();
    }

    start() {
        if (this.interval) return;
        // First sample shortly after boot so history starts immediately.
        setTimeout(() => this.sampleAll(), 5000);
        this.interval = setInterval(() => this.sampleAll(), SAMPLE_INTERVAL_MS);
        console.log('📈 Metrics sampler started (every 60s, 7 day retention)');
    }

    stop() {
        if (this.interval) {
            clearInterval(this.interval);
            this.interval = null;
        }
    }

    async sampleAll() {
        // Skip if the previous pass is still going (slow or unreachable Redis).
        if (this.running) return;
        this.running = true;

        try {
            const connections = db.prepare('SELECT * FROM connections').all();
            for (const connection of connections) {
                try {
                    await this.sampleConnection(connection);
                } catch (error) {
                    this.lastSample.set(connection.id, { at: Date.now(), ok: false, error: error.message });
                    console.error(`[Metrics] Sample failed for ${connection.name}: ${error.message}`);
                }
            }
            const now = Date.now();
            rollupRecentHours(now);
            pruneStmt.run(now - RETENTION_MS);
            pruneHourlyStmt.run(now - HOURLY_RETENTION_MS);
        } finally {
            this.running = false;
        }
    }

    async sampleConnection(connection) {
        const capturedAt = Date.now();
        // Stored wait covers only jobs that started since the previous sample,
        // so a slow start is recorded once instead of by every sample whose
        // 5-minute window still contains it. After a gap (first run, a skipped
        // pass) it widens up to the whole window so nothing is dropped.
        const recentWaitMs = recentWaitWindow(capturedAt, this.lastStoredAt.get(connection.id), SAMPLE_WINDOW_MS);

        // Force a queue-list rescan here, on the background timer, so the cache
        // is rewritten every minute. Interactive requests then always hit a warm
        // cache instead of one of them occasionally paying for a keyspace scan.
        await queueManager.listQueues(connection.id, connection, { force: true });

        const [stats, workerInfo] = await Promise.all([
            queueManager.getThroughput(connection.id, connection, {
                windowMs: SAMPLE_WINDOW_MS,
                maxEntries: 1000,
                recentWaitMs,
            }),
            queueManager.getWorkers(connection.id, connection).catch(() => null),
        ]);

        // Only persist queues that are doing something. Thousands of idle-forever
        // queues would otherwise dominate the table.
        const interesting = stats.filter(q =>
            q.backlog.total > 0 || q.events.completed > 0 || q.events.failed > 0 || q.events.added > 0
        );

        const rows = interesting.map(q => ({
            connection_id: connection.id,
            queue_name: q.name,
            captured_at: capturedAt,
            waiting: q.backlog.waiting,
            active: q.backlog.active,
            delayed: q.backlog.delayed,
            prioritized: q.backlog.prioritized,
            failed: q.counts.failed || 0,
            completed: q.counts.completed || 0,
            backlog: q.backlog.total,
            processed_per_min: q.rate.processedPerMin,
            added_per_min: q.rate.addedPerMin,
            failed_per_min: q.rate.failedPerMin,
            avg_duration_ms: q.duration.avgMs,
            workers: workerInfo?.supported
                ? (workerInfo.byQueue[q.name]?.workers.length ?? 0)
                : null,
            paused: q.paused ? 1 : 0,
            duration_p95_ms: q.duration.p95Ms ?? null,
            wait_p95_ms: q.waitRecent?.p95Ms ?? null,
            wait_avg_ms: q.waitRecent?.avgMs ?? null,
        }));

        if (rows.length) insertMany(rows);
        this.lastStoredAt.set(connection.id, capturedAt);

        this.lastSample.set(connection.id, { at: capturedAt, ok: true, queues: rows.length });
        await alertService.evaluateQueueRules(connection, stats, workerInfo);
        try {
            await sloService.evaluateConnection(connection, capturedAt);
        } catch (error) {
            console.error(`[SLO] Evaluation failed for ${connection.name}: ${error.message}`);
        }
    }

    /**
     * One queue's metrics over time. Up to 7 days reads the raw per-minute
     * samples; longer ranges read the hourly rollups.
     */
    getQueueMetrics(connectionId, queueName, { hours = 24, bucketMinutes = null } = {}) {
        const now = Date.now();
        const since = now - hours * HOUR_MS;
        const useHourly = hours > 168;
        // Aim for ~120 points whatever the range.
        const bucketMs = Math.max(useHourly ? HOUR_MS : 60000,
            (bucketMinutes ? bucketMinutes * 60000 : Math.ceil((hours * HOUR_MS) / 120 / 60000) * 60000));

        const rows = useHourly
            ? db.prepare(`
                SELECT (hour / ?) * ? AS bucket,
                    SUM(samples) AS samples,
                    SUM(backlog_avg * samples) / SUM(samples) AS backlog,
                    MAX(backlog_max) AS backlog_max,
                    SUM(processed_per_min * samples) / SUM(samples) AS processed,
                    SUM(added_per_min * samples) / SUM(samples) AS added,
                    SUM(failed_per_min * samples) / SUM(samples) AS failed,
                    SUM(duration_avg_ms * samples) / SUM(CASE WHEN duration_avg_ms IS NULL THEN 0 ELSE samples END) AS duration_avg,
                    MAX(duration_p95_ms) AS duration_p95,
                    MAX(wait_p95_ms) AS wait_p95,
                    MIN(workers_min) AS workers_min
                FROM queue_metrics_hourly
                WHERE connection_id = ? AND queue_name = ? AND hour >= ?
                GROUP BY bucket ORDER BY bucket`).all(bucketMs, bucketMs, connectionId, queueName, since)
            : db.prepare(`
                SELECT (captured_at / ?) * ? AS bucket,
                    COUNT(*) AS samples,
                    AVG(backlog) AS backlog,
                    MAX(backlog) AS backlog_max,
                    AVG(processed_per_min) AS processed,
                    AVG(added_per_min) AS added,
                    AVG(failed_per_min) AS failed,
                    AVG(avg_duration_ms) AS duration_avg,
                    MAX(duration_p95_ms) AS duration_p95,
                    MAX(wait_p95_ms) AS wait_p95,
                    MIN(workers) AS workers_min
                FROM queue_snapshots
                WHERE connection_id = ? AND queue_name = ? AND captured_at >= ?
                GROUP BY bucket ORDER BY bucket`).all(bucketMs, bucketMs, connectionId, queueName, since);

        const r2 = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100);
        return {
            source: useHourly ? 'hourly' : 'raw',
            bucketMs,
            from: since,
            to: now,
            points: rows.map((r) => ({
                at: r.bucket,
                samples: r.samples,
                backlog: r2(r.backlog),
                backlogMax: r.backlog_max,
                processedPerMin: r2(r.processed),
                addedPerMin: r2(r.added),
                failedPerMin: r2(r.failed),
                failureRatePct: r.processed > 0 ? r2((r.failed / r.processed) * 100) : null,
                durationAvgMs: r.duration_avg === null ? null : Math.round(r.duration_avg),
                durationP95Ms: r.duration_p95,
                waitP95Ms: r.wait_p95,
                workersMin: r.workers_min,
            })),
        };
    }

    /**
     * Snapshot history, optionally bucketed to keep the payload small.
     * @param {number} connectionId
     * @param {object} options
     * @param {string} [options.queueName] Single queue, or all queues aggregated.
     * @param {number} [options.hours] How far back to look.
     * @param {number} [options.bucketMinutes] Bucket width; 1 returns raw samples.
     */
    getHistory(connectionId, { queueName = null, hours = 6, bucketMinutes = 5 } = {}) {
        const since = Date.now() - hours * 60 * 60 * 1000;
        const bucketMs = Math.max(1, bucketMinutes) * 60 * 1000;

        const params = [bucketMs, bucketMs, connectionId, since];
        let where = 'connection_id = ? AND captured_at >= ?';
        if (queueName) {
            where += ' AND queue_name = ?';
            params.push(queueName);
        }

        // Within a bucket, backlog is averaged per queue then summed across
        // queues via SUM over the per-sample totals divided by sample count.
        const rows = db.prepare(`
            SELECT
                (captured_at / ?) * ? AS bucket,
                COUNT(DISTINCT captured_at) AS samples,
                COUNT(DISTINCT queue_name) AS queues,
                SUM(backlog) AS backlog_sum,
                MAX(backlog) AS backlog_max,
                SUM(failed) AS failed_sum,
                SUM(processed_per_min) AS processed_sum,
                SUM(added_per_min) AS added_sum,
                AVG(avg_duration_ms) AS avg_duration_ms,
                SUM(workers) AS workers_sum
            FROM queue_snapshots
            WHERE ${where}
            GROUP BY bucket
            ORDER BY bucket ASC
        `).all(...params);

        return rows.map(r => ({
            at: r.bucket,
            samples: r.samples,
            queues: r.queues,
            // Divide the summed-per-sample values by the number of samples in
            // the bucket to get the average across the bucket.
            backlog: r.samples ? Math.round(r.backlog_sum / r.samples) : 0,
            backlogMax: r.backlog_max || 0,
            failed: r.samples ? Math.round(r.failed_sum / r.samples) : 0,
            processedPerMin: r.samples ? Math.round((r.processed_sum / r.samples) * 100) / 100 : 0,
            addedPerMin: r.samples ? Math.round((r.added_sum / r.samples) * 100) / 100 : 0,
            avgDurationMs: r.avg_duration_ms !== null ? Math.round(r.avg_duration_ms) : null,
            workers: r.samples && r.workers_sum !== null ? Math.round(r.workers_sum / r.samples) : null,
        }));
    }

    /**
     * Per-queue sums over the last `windowMs` of samples, for averaging rates
     * over windows longer than a live event read can cover. `passes` is the
     * number of sampler runs that stored anything: a queue missing from a run
     * was idle in it (idle queues are not stored), so its average counts it
     * as zero. coverageMs is how much of the window the samples span.
     */
    getThroughputHistory(connectionId, windowMs, now = Date.now()) {
        const since = now - windowMs;
        const pass = db.prepare(`
            SELECT COUNT(DISTINCT captured_at) AS passes, MIN(captured_at) AS first
            FROM queue_snapshots WHERE connection_id = ? AND captured_at >= ? AND captured_at <= ?`).get(connectionId, since, now);
        const rows = db.prepare(`
            SELECT queue_name,
                COUNT(*) AS samples,
                SUM(processed_per_min) AS processed_sum,
                SUM(added_per_min) AS added_sum,
                SUM(failed_per_min) AS failed_sum,
                SUM(CASE WHEN avg_duration_ms IS NOT NULL THEN avg_duration_ms * processed_per_min END) AS duration_weighted_sum,
                SUM(CASE WHEN avg_duration_ms IS NOT NULL THEN processed_per_min END) AS duration_weight,
                MAX(duration_p95_ms) AS duration_p95_max,
                MAX(wait_p95_ms) AS wait_p95_max
            FROM queue_snapshots
            WHERE connection_id = ? AND captured_at >= ? AND captured_at <= ?
            GROUP BY queue_name`).all(connectionId, since, now);
        const passes = pass.passes || 0;
        return {
            passes,
            coverageMs: passes ? Math.min(windowMs, passes * SAMPLE_INTERVAL_MS) : 0,
            firstAt: pass.first || null,
            byQueue: new Map(rows.map((r) => [r.queue_name, r])),
        };
    }

    /**
     * Finished-jobs-per-minute for every queue over the last `minutes`, in
     * `bucketMinutes` steps: the small line drawn in each row of the queue
     * board. One query for the whole connection. A queue that was idle in a
     * bucket has no sample there (idle queues are not stored), so the gap is
     * filled with zero.
     */
    getSparklines(connectionId, { minutes = 60, bucketMinutes = 2, now = Date.now() } = {}) {
        const bucketMs = bucketMinutes * 60000;
        const buckets = Math.max(1, Math.round(minutes / bucketMinutes));
        const end = Math.floor(now / bucketMs) * bucketMs;
        const start = end - (buckets - 1) * bucketMs;
        const rows = db.prepare(`
            SELECT queue_name, (captured_at / ?) * ? AS bucket, AVG(processed_per_min) AS processed
            FROM queue_snapshots
            WHERE connection_id = ? AND captured_at >= ? AND captured_at < ?
            GROUP BY queue_name, bucket`).all(bucketMs, bucketMs, connectionId, start, end + bucketMs);
        const queues = {};
        for (const row of rows) {
            const index = Math.round((row.bucket - start) / bucketMs);
            if (index < 0 || index >= buckets) continue;
            if (!queues[row.queue_name]) queues[row.queue_name] = new Array(buckets).fill(0);
            queues[row.queue_name][index] = Math.round((row.processed || 0) * 100) / 100;
        }
        return { from: start, to: end + bucketMs, bucketMs, buckets, queues };
    }

    /** Most recent `limit` backlog values for one queue, oldest first. */
    getRecentBacklog(connectionId, queueName, limit = 5) {
        const rows = db.prepare(`
            SELECT backlog FROM queue_snapshots
            WHERE connection_id = ? AND queue_name = ?
            ORDER BY captured_at DESC
            LIMIT ?
        `).all(connectionId, queueName, limit);

        return rows.map(r => r.backlog).reverse();
    }
}

export default new MetricsService();
