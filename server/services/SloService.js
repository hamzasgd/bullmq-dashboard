import axios from 'axios';
import db from '../config/database.js';
import { SLO_METRICS, evaluateSlo, shouldNotify, queueMatcher } from './metrics/slo.js';

// Evaluates SLO rules against the sampler's snapshots after every sample, keeps
// each (rule, queue) status in slo_state, records transitions in slo_events and
// notifies Slack and/or a webhook when one gets worse or recovers.

const HOUR = 3600000;
const NOTIFY_TIMEOUT_MS = 5000;

const COLUMNS = 'captured_at, queue_name, backlog, processed_per_min, failed_per_min, duration_p95_ms, wait_p95_ms, workers';

const stmts = {
    rules: db.prepare('SELECT * FROM slo_rules WHERE connection_id = ? AND enabled = 1'),
    rule: db.prepare('SELECT * FROM slo_rules WHERE id = ?'),
    samplesOne: db.prepare(`SELECT ${COLUMNS} FROM queue_snapshots WHERE connection_id = ? AND queue_name = ? AND captured_at >= ? ORDER BY captured_at`),
    samplesAll: db.prepare(`SELECT ${COLUMNS} FROM queue_snapshots WHERE connection_id = ? AND captured_at >= ? ORDER BY captured_at`),
    state: db.prepare('SELECT * FROM slo_state WHERE rule_id = ? AND queue_name = ?'),
    statesForRule: db.prepare('SELECT * FROM slo_state WHERE rule_id = ?'),
    upsertState: db.prepare(`
        INSERT INTO slo_state (rule_id, queue_name, status, since, attained_pct, budget_used, burn_rate_1h, current_value, samples, updated_at)
        VALUES (@rule_id, @queue_name, @status, @since, @attained_pct, @budget_used, @burn_rate_1h, @current_value, @samples, @updated_at)
        ON CONFLICT (rule_id, queue_name) DO UPDATE SET
            status = excluded.status, since = excluded.since, attained_pct = excluded.attained_pct,
            budget_used = excluded.budget_used, burn_rate_1h = excluded.burn_rate_1h,
            current_value = excluded.current_value, samples = excluded.samples, updated_at = excluded.updated_at`),
    insertEvent: db.prepare(`
        INSERT INTO slo_events (rule_id, queue_name, from_status, to_status, at, attained_pct, budget_used)
        VALUES (?, ?, ?, ?, ?, ?, ?)`),
    markEvent: db.prepare('UPDATE slo_events SET notified = ?, notify_error = ? WHERE id = ?'),
    slack: db.prepare('SELECT slack_webhook_url FROM alert_settings WHERE connection_id = ? AND enabled = 1'),
    pruneEvents: db.prepare('DELETE FROM slo_events WHERE at < ?'),
};

const STATUS_EMOJI = { breached: '🚨', 'at-risk': '⚠️', ok: '✅' };

function describeRule(rule) {
    const def = SLO_METRICS[rule.metric];
    const op = def.better === 'lower' ? '≤' : '≥';
    return `${def.label} ${op} ${rule.threshold}${def.unit === '%' ? '%' : ` ${def.unit}`} for ${rule.objective}% of the last ${rule.window_hours}h`;
}

class SloService {
    // Evaluate every enabled rule of a connection.
    async evaluateConnection(connection, now = Date.now()) {
        const rules = stmts.rules.all(connection.id);
        for (const rule of rules) {
            await this.evaluateRule(rule, connection, now);
        }
        // Transitions older than 30 days are only noise.
        stmts.pruneEvents.run(now - 30 * 24 * HOUR);
    }

    async evaluateRule(rule, connection, now = Date.now()) {
        const from = now - rule.window_hours * HOUR;
        const byQueue = new Map();
        if (rule.queue_name.includes('*')) {
            // "*" or a pattern like "emails-shard-*": each matching queue is
            // judged on its own.
            const matches = queueMatcher(rule.queue_name);
            for (const row of stmts.samplesAll.all(rule.connection_id, from)) {
                if (!matches(row.queue_name)) continue;
                if (!byQueue.has(row.queue_name)) byQueue.set(row.queue_name, []);
                byQueue.get(row.queue_name).push(row);
            }
            // Queues that went quiet keep their last state; mark them no-data.
            for (const st of stmts.statesForRule.all(rule.id)) {
                if (matches(st.queue_name) && !byQueue.has(st.queue_name)) byQueue.set(st.queue_name, []);
            }
        } else {
            byQueue.set(rule.queue_name, stmts.samplesOne.all(rule.connection_id, rule.queue_name, from));
        }

        const results = [];
        for (const [queueName, samples] of byQueue) {
            const result = evaluateSlo(samples, rule, now);
            const prev = stmts.state.get(rule.id, queueName);
            const changed = !prev || prev.status !== result.status;
            stmts.upsertState.run({
                rule_id: rule.id,
                queue_name: queueName,
                status: result.status,
                since: changed ? now : prev.since,
                attained_pct: result.attainedPct,
                budget_used: result.budgetUsed,
                burn_rate_1h: result.burnRate1h,
                current_value: result.current,
                samples: result.samples,
                updated_at: now,
            });
            if (changed) {
                const eventId = stmts.insertEvent.run(rule.id, queueName, prev?.status ?? null, result.status, now,
                    result.attainedPct, result.budgetUsed).lastInsertRowid;
                if (shouldNotify(prev?.status ?? null, result.status)) {
                    const { sent, error } = await this.notify(rule, connection, queueName, prev?.status ?? null, result);
                    stmts.markEvent.run(sent, error ?? (sent === 0 ? 'no notification channel configured' : null), eventId);
                }
            }
            results.push({ queueName, ...result });
        }
        return results;
    }

    // Returns { sent: channels that accepted it, error: message or null }.
    async notify(rule, connection, queueName, from, result) {
        const errors = [];
        let sent = 0;
        const emoji = STATUS_EMOJI[result.status] || '';
        const headline = `${emoji} SLO ${result.status === 'ok' ? 'recovered' : result.status}: ${rule.name}`;
        const detail = `${describeRule(rule)} · queue ${queueName} · attained ${result.attainedPct}%`
            + ` · error budget used ${Math.round((result.budgetUsed ?? 0) * 100)}%`
            + (result.burnRate1h !== null ? ` · burning ${result.burnRate1h}x over the last hour` : '');

        if (rule.notify_slack) {
            const slack = stmts.slack.get(rule.connection_id);
            if (slack?.slack_webhook_url) {
                try {
                    await axios.post(slack.slack_webhook_url, {
                        text: `${headline} (${connection.name})`,
                        blocks: [
                            { type: 'section', text: { type: 'mrkdwn', text: `*${headline}*\n*${connection.name}* · ${detail}` } },
                        ],
                    }, { timeout: NOTIFY_TIMEOUT_MS });
                    sent += 1;
                } catch (error) {
                    errors.push(`slack: ${error.message}`);
                }
            }
        }
        if (rule.webhook_url) {
            try {
                await axios.post(rule.webhook_url, {
                    type: 'slo.transition',
                    connection: { id: connection.id, name: connection.name },
                    rule: {
                        id: rule.id, name: rule.name, metric: rule.metric, threshold: rule.threshold,
                        objective: rule.objective, windowHours: rule.window_hours,
                    },
                    queue: queueName,
                    from,
                    to: result.status,
                    attainedPct: result.attainedPct,
                    budgetUsed: result.budgetUsed,
                    burnRate1h: result.burnRate1h,
                    currentValue: result.current,
                    at: new Date().toISOString(),
                }, { timeout: NOTIFY_TIMEOUT_MS });
                sent += 1;
            } catch (error) {
                errors.push(`webhook: ${error.message}`);
            }
        }
        if (errors.length) console.error(`[SLO] Notify failed for rule ${rule.id}: ${errors.join('; ')}`);
        return { sent, error: errors.length ? errors.join('; ') : null };
    }

    // Rules with their per-queue state and the latest transitions.
    getOverview(connectionId) {
        const rules = db.prepare('SELECT * FROM slo_rules WHERE connection_id = ? ORDER BY id').all(connectionId);
        const events = db.prepare(`
            SELECT e.* FROM slo_events e JOIN slo_rules r ON r.id = e.rule_id
            WHERE r.connection_id = ? ORDER BY e.at DESC LIMIT 50`).all(connectionId);
        return {
            metrics: SLO_METRICS_PUBLIC,
            rules: rules.map((r) => ({
                ...toApiRule(r),
                description: describeRule(r),
                states: stmts.statesForRule.all(r.id).map((s) => ({
                    queueName: s.queue_name,
                    status: s.status,
                    since: s.since,
                    attainedPct: s.attained_pct,
                    budgetUsed: s.budget_used,
                    burnRate1h: s.burn_rate_1h,
                    currentValue: s.current_value,
                    samples: s.samples,
                    updatedAt: s.updated_at,
                })),
            })),
            events: events.map((e) => ({
                id: e.id, ruleId: e.rule_id, queueName: e.queue_name, from: e.from_status, to: e.to_status,
                at: e.at, attainedPct: e.attained_pct, budgetUsed: e.budget_used,
                notified: e.notified, notifyError: e.notify_error,
            })),
        };
    }
}

export const SLO_METRICS_PUBLIC = Object.fromEntries(
    Object.entries(SLO_METRICS).map(([k, v]) => [k, { label: v.label, unit: v.unit, better: v.better }])
);

export function toApiRule(r) {
    return {
        id: r.id,
        connectionId: r.connection_id,
        queueName: r.queue_name,
        name: r.name,
        metric: r.metric,
        threshold: r.threshold,
        objective: r.objective,
        windowHours: r.window_hours,
        enabled: Boolean(r.enabled),
        notifySlack: Boolean(r.notify_slack),
        webhookUrl: r.webhook_url,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
    };
}

export default new SloService();
