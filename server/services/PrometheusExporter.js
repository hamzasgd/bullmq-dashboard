import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import db from '../config/database.js';
import metricsService from './MetricsService.js';
import { formatMetrics } from './metrics/prometheus.js';

// Builds the /metrics page from what the sampler already stored, so a scrape
// never touches Redis however often Prometheus calls. Values are as fresh as
// the last sample (one per minute).

const TOKEN_KEY = 'prometheus_token_sha256';
// A queue missing from the last 10 minutes of samples was idle (the sampler
// skips idle queues) and is left out rather than reported with stale numbers.
const FRESH_MS = 10 * 60000;

const sha256 = (value) => createHash('sha256').update(String(value)).digest();

export function tokenStatus() {
    const row = db.prepare('SELECT updated_at FROM app_settings WHERE key = ?').get(TOKEN_KEY);
    return {
        enabled: Boolean(process.env.METRICS_TOKEN) || Boolean(row),
        source: process.env.METRICS_TOKEN ? 'env' : row ? 'settings' : null,
        createdAt: row ? row.updated_at : null,
    };
}

// Returns the new token once; only its hash is stored.
export function rotateToken() {
    const token = `bmd_${randomBytes(24).toString('base64url')}`;
    db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run(TOKEN_KEY, sha256(token).toString('hex'), Date.now());
    return token;
}

export function disableToken() {
    return db.prepare('DELETE FROM app_settings WHERE key = ?').run(TOKEN_KEY).changes > 0;
}

// 'ok' | 'disabled' | 'unauthorized'
export function checkToken(authorizationHeader) {
    const envToken = process.env.METRICS_TOKEN;
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(TOKEN_KEY);
    if (!envToken && !row) return 'disabled';
    const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader || '');
    if (!match) return 'unauthorized';
    const presented = sha256(match[1].trim());
    const candidates = [];
    if (envToken) candidates.push(sha256(envToken));
    if (row) candidates.push(Buffer.from(row.value, 'hex'));
    return candidates.some((c) => c.length === presented.length && timingSafeEqual(c, presented)) ? 'ok' : 'unauthorized';
}

export function buildMetrics(now = Date.now()) {
    const connections = new Map(db.prepare('SELECT id, name FROM connections').all().map((c) => [c.id, c.name]));
    const latest = db.prepare(`
        SELECT s.* FROM queue_snapshots s
        JOIN (SELECT connection_id, queue_name, MAX(captured_at) AS m FROM queue_snapshots
              WHERE captured_at >= ? GROUP BY connection_id, queue_name) l
          ON l.connection_id = s.connection_id AND l.queue_name = s.queue_name AND l.m = s.captured_at
    `).all(now - FRESH_MS);

    const ql = (r) => ({ connection: connections.get(r.connection_id) ?? String(r.connection_id), connection_id: r.connection_id, queue: r.queue_name });
    const fam = (name, help, value, type = 'gauge') => ({ name, help, type, samples: latest.map((r) => ({ labels: ql(r), value: value(r) })) });
    const sec = (ms) => (ms === null || ms === undefined ? null : ms / 1000);

    const jobs = {
        name: 'bullmq_queue_jobs',
        help: 'Jobs in the queue by state, at the last sample.',
        type: 'gauge',
        samples: latest.flatMap((r) => ['waiting', 'active', 'delayed', 'prioritized', 'failed', 'completed']
            .map((state) => ({ labels: { ...ql(r), state }, value: r[state] }))),
    };

    const sloRows = db.prepare(`
        SELECT r.id, r.name, r.metric, r.connection_id, r.objective, s.queue_name, s.status, s.attained_pct, s.budget_used, s.burn_rate_1h
        FROM slo_state s JOIN slo_rules r ON r.id = s.rule_id WHERE r.enabled = 1
    `).all();
    const sl = (r) => ({ connection: connections.get(r.connection_id) ?? String(r.connection_id), connection_id: r.connection_id, queue: r.queue_name, slo: r.name, slo_id: r.id });
    const sloFam = (name, help, value) => ({ name, help, type: 'gauge', samples: sloRows.map((r) => ({ labels: sl(r), value: value(r) })) });

    const sampler = [...connections.keys()].map((id) => ({ id, s: metricsService.lastSample.get(id) }));

    return formatMetrics([
        jobs,
        fam('bullmq_queue_backlog', 'Waiting + prioritized + delayed + active jobs.', (r) => r.backlog),
        fam('bullmq_queue_processed_per_minute', 'Jobs finished (completed + failed) per minute over the sample window.', (r) => r.processed_per_min),
        fam('bullmq_queue_added_per_minute', 'Jobs added per minute over the sample window.', (r) => r.added_per_min),
        fam('bullmq_queue_failed_per_minute', 'Jobs failed per minute over the sample window.', (r) => r.failed_per_min),
        fam('bullmq_queue_job_duration_avg_seconds', 'Average processing time.', (r) => sec(r.avg_duration_ms)),
        fam('bullmq_queue_job_duration_p95_seconds', '95th percentile processing time.', (r) => sec(r.duration_p95_ms)),
        fam('bullmq_queue_wait_p95_seconds', '95th percentile time from added to processing start.', (r) => sec(r.wait_p95_ms)),
        fam('bullmq_queue_workers', 'Connected workers (absent when CLIENT LIST is not allowed).', (r) => r.workers),
        fam('bullmq_queue_paused', '1 when the queue is paused.', (r) => r.paused),
        fam('bullmq_queue_sample_timestamp_seconds', 'When these queue values were sampled.', (r) => r.captured_at / 1000),
        sloFam('bullmq_slo_attained_ratio', 'Share of good samples in the SLO window (0-1).', (r) => (r.attained_pct === null ? null : r.attained_pct / 100)),
        sloFam('bullmq_slo_objective_ratio', 'The SLO objective (0-1).', (r) => r.objective / 100),
        sloFam('bullmq_slo_error_budget_used_ratio', 'Error budget used; >= 1 means the SLO is breached.', (r) => r.budget_used),
        sloFam('bullmq_slo_burn_rate_1h', 'How fast the error budget was spent over the last hour (1 = sustainable).', (r) => r.burn_rate_1h),
        {
            name: 'bullmq_slo_status',
            help: '1 for the SLO\'s current status (ok, at-risk, breached, no-data).',
            type: 'gauge',
            samples: sloRows.map((r) => ({ labels: { ...sl(r), status: r.status }, value: 1 })),
        },
        {
            name: 'bullmq_dashboard_sampler_up',
            help: '1 when the last sample of this connection succeeded.',
            type: 'gauge',
            samples: sampler.filter((x) => x.s).map(({ id, s }) => ({ labels: { connection: connections.get(id), connection_id: id }, value: s.ok ? 1 : 0 })),
        },
        {
            name: 'bullmq_dashboard_sampler_last_run_timestamp_seconds',
            help: 'When this connection was last sampled.',
            type: 'gauge',
            samples: sampler.filter((x) => x.s).map(({ id, s }) => ({ labels: { connection: connections.get(id), connection_id: id }, value: s.at / 1000 })),
        },
    ]);
}
