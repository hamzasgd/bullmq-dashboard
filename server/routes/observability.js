import express from 'express';
import db from '../config/database.js';
import metricsService from '../services/MetricsService.js';
import sloService, { toApiRule } from '../services/SloService.js';
import { normalizeSloRule } from '../services/metrics/slo.js';
import { tokenStatus, rotateToken, disableToken } from '../services/PrometheusExporter.js';
import { logAudit } from '../utils/audit.js';

// Metrics history, SLO rules and the Prometheus endpoint's token. Mounted
// under /api behind auth; the /metrics scrape itself is in server/index.js.
const router = express.Router();

const route = (handler) => async (req, res) => {
    try {
        res.json(await handler(req, res));
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
};
const fail = (status, message) => Object.assign(new Error(message), { status });

function loadConnection(connectionId) {
    const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);
    if (!connection) throw fail(404, 'Connection not found');
    return connection;
}

function loadRule(connectionId, ruleId) {
    const rule = db.prepare('SELECT * FROM slo_rules WHERE id = ? AND connection_id = ?').get(ruleId, connectionId);
    if (!rule) throw fail(404, 'SLO rule not found');
    return rule;
}

// One queue's history. ?hours=1..2160 (90 days); above 168 reads hourly rollups.
router.get('/:connectionId/queues/:queueName/metrics', route((req) => {
    const connection = loadConnection(req.params.connectionId);
    const hours = Math.min(Math.max(Number(req.query.hours) || 24, 1), 2160);
    return metricsService.getQueueMetrics(connection.id, req.params.queueName, { hours });
}));

router.get('/:connectionId/slos', route((req) => {
    const connection = loadConnection(req.params.connectionId);
    return sloService.getOverview(connection.id);
}));

router.post('/:connectionId/slos', route(async (req) => {
    const connection = loadConnection(req.params.connectionId);
    const { rule, error } = normalizeSloRule(req.body);
    if (error) throw fail(400, error);
    const now = Date.now();
    const id = db.prepare(`INSERT INTO slo_rules
        (connection_id, queue_name, name, metric, threshold, objective, window_hours, enabled, notify_slack, webhook_url, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(connection.id, rule.queueName, rule.name, rule.metric, rule.threshold,
        rule.objective, rule.windowHours, rule.enabled ? 1 : 0, rule.notifySlack ? 1 : 0, rule.webhookUrl, now, now).lastInsertRowid;
    logAudit(req.user.id, 'slo.create', { connectionId: connection.id, ruleId: Number(id), name: rule.name });
    const saved = loadRule(connection.id, id);
    if (saved.enabled) await sloService.evaluateRule(saved, connection);
    return toApiRule(saved);
}));

router.put('/:connectionId/slos/:ruleId', route(async (req) => {
    const connection = loadConnection(req.params.connectionId);
    const existing = loadRule(connection.id, req.params.ruleId);
    const { rule, error } = normalizeSloRule(req.body);
    if (error) throw fail(400, error);
    db.prepare(`UPDATE slo_rules SET queue_name = ?, name = ?, metric = ?, threshold = ?, objective = ?, window_hours = ?,
        enabled = ?, notify_slack = ?, webhook_url = ?, updated_at = ? WHERE id = ?`).run(rule.queueName, rule.name, rule.metric,
        rule.threshold, rule.objective, rule.windowHours, rule.enabled ? 1 : 0, rule.notifySlack ? 1 : 0, rule.webhookUrl, Date.now(), existing.id);
    // The definition changed: old per-queue states no longer describe it.
    db.prepare('DELETE FROM slo_state WHERE rule_id = ?').run(existing.id);
    logAudit(req.user.id, 'slo.update', { connectionId: connection.id, ruleId: existing.id, name: rule.name });
    const saved = loadRule(connection.id, existing.id);
    if (saved.enabled) await sloService.evaluateRule(saved, connection);
    return toApiRule(saved);
}));

router.delete('/:connectionId/slos/:ruleId', route((req) => {
    const connection = loadConnection(req.params.connectionId);
    const rule = loadRule(connection.id, req.params.ruleId);
    db.prepare('DELETE FROM slo_rules WHERE id = ?').run(rule.id);
    logAudit(req.user.id, 'slo.delete', { connectionId: connection.id, ruleId: rule.id, name: rule.name });
    return { success: true };
}));

// Send a sample notification through the rule's channels.
router.post('/:connectionId/slos/:ruleId/test', route(async (req) => {
    const connection = loadConnection(req.params.connectionId);
    const rule = loadRule(connection.id, req.params.ruleId);
    if (!rule.notify_slack && !rule.webhook_url) throw fail(400, 'This rule has no notification channel');
    const { sent, error } = await sloService.notify(rule, connection, rule.queue_name === '*' ? '(test)' : rule.queue_name, 'ok',
        { status: 'at-risk', attainedPct: rule.objective, budgetUsed: 0.8, burnRate1h: null, current: null });
    if (error) throw fail(502, error);
    if (sent === 0) throw fail(400, 'Nothing to send to: add a Slack webhook under Alerts (and enable it), or a webhook URL on this SLO');
    return { success: true, sent };
}));

router.get('/metrics-endpoint', route(() => tokenStatus()));

// Create or rotate the scrape token. The token is only ever returned here.
router.post('/metrics-endpoint/token', route((req) => {
    if (process.env.METRICS_TOKEN) throw fail(409, 'METRICS_TOKEN is set in the environment; change it there');
    const token = rotateToken();
    logAudit(req.user.id, 'metrics.token.rotate', {});
    return { token, ...tokenStatus() };
}));

router.delete('/metrics-endpoint/token', route((req) => {
    const removed = disableToken();
    logAudit(req.user.id, 'metrics.token.disable', {});
    return { removed, ...tokenStatus() };
}));

export default router;
