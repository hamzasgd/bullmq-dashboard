import express from 'express';
import db from '../config/database.js';
import queueManager from '../services/QueueManager.js';
import metricsService from '../services/MetricsService.js';
import { logAudit } from '../utils/audit.js';
import { normalizeProfile, presetProfile, PRESETS, PROFILE_FIELDS } from '../services/queue/profiles.js';
import jobHistory from '../services/JobHistory.js';
import { NAME_FIELD, MAX_HISTORY_DAYS, breakdownSummary, rangeWords } from '../services/queue/historyEvents.js';
import { SEARCH_OPS } from '../services/queue/debugAnalysis.js';
import { applyHistory, summarizeThroughput } from '../services/queue/throughputState.js';
import { annotateGroups, noteForReason, adviceWithNote } from '../services/KnownCauses.js';

const router = express.Router();

// Get jobs of a given state across ALL queues in a connection
// e.g. GET /:connectionId/jobs/active or /:connectionId/jobs/failed
const AGGREGATE_STATES = ['waiting', 'active', 'completed', 'failed', 'delayed'];

// Throughput window in minutes, clamped to what a capped event stream can answer.
const parseWindowMs = (value) => {
    const minutes = Math.min(Math.max(parseInt(value) || 15, 1), 720);
    return minutes * 60 * 1000;
};

// Up to this window the Throughput overview reads the event stream live; longer
// windows use the stored per-minute history.
const LIVE_WINDOW_MS = 5 * 60 * 1000;

// Bulk operations are capped so a single request can't tie up the event loop.
const MAX_BULK_IDS = 1000;

const validateIds = (ids) => {
    if (!Array.isArray(ids) || ids.length === 0) {
        return { error: 'ids must be a non-empty array' };
    }
    if (ids.length > MAX_BULK_IDS) {
        return { error: `Too many ids (max ${MAX_BULK_IDS} per request)` };
    }
    const cleaned = ids.map(id => String(id)).filter(Boolean);
    if (cleaned.length === 0) {
        return { error: 'ids must contain at least one valid job id' };
    }
    return { ids: cleaned };
};

// The profile a queue's diagnostics use: the saved one, else a preset picked by
// sampling its jobs. Returns { profile, source: 'saved' | 'detected', detected }.
const resolveQueueProfile = async (connectionId, queueName, connection) => {
    const row = db.prepare('SELECT profile FROM queue_profiles WHERE connection_id = ? AND queue_name = ?')
        .get(connectionId, queueName);
    if (row) {
        let stored = null;
        try { stored = JSON.parse(row.profile); } catch { /* fall through to detection */ }
        // "auto" rows keep only the queue's own settings (picked columns,
        // history days); the diagnostic fields are still auto-detected.
        if (stored?.auto === true) {
            const found = await queueManager.detectQueuePreset(connectionId, queueName, connection);
            const { profile: mixed } = normalizeProfile({
                ...presetProfile(found.preset), columns: stored.columns, historyDays: stored.historyDays,
            });
            if (mixed) return { profile: mixed, source: 'detected', detected: found };
        }
        const { profile } = stored ? normalizeProfile(stored) : {};
        if (profile) return { profile, source: 'saved', detected: null };
    }
    const detected = await queueManager.detectQueuePreset(connectionId, queueName, connection);
    return { profile: presetProfile(detected.preset), source: 'detected', detected };
};

// Older clients passed fields per request (?dedupField=..., significantFields
// in the body). Still honoured, layered over the resolved profile.
const withOverrides = (profile, overrides) => {
    const picked = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
    if (Object.keys(picked).length === 0) return { profile };
    return normalizeProfile({ ...profile, ...picked, preset: 'custom' });
};

const buildTotals = summarizeThroughput;

router.get('/:connectionId/jobs/:state', async (req, res) => {
    try {
        const { connectionId, state } = req.params;
        const { limit = '100' } = req.query;

        if (!AGGREGATE_STATES.includes(state)) {
            return res.status(400).json({
                error: `Invalid state '${state}'. Must be one of: ${AGGREGATE_STATES.join(', ')}`
            });
        }

        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const parsedLimit = Math.min(Math.max(parseInt(limit) || 100, 1), 1000);

        const jobs = await queueManager.getJobsByStateAcrossQueues(
            parseInt(connectionId),
            connection,
            state,
            parsedLimit
        );

        res.json(jobs);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get all queues for a connection
router.get('/:connectionId/queues', async (req, res) => {
    try {
        const connectionId = req.params.connectionId;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const queues = await queueManager.listQueues(parseInt(connectionId), connection, {
            force: req.query.refresh === 'true'
        });
        res.json(queues);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get all queues AND their job counts in one request (one Redis pipeline).
// Replaces the N-requests-per-refresh pattern the UI used to do.
router.get('/:connectionId/queue-stats', async (req, res) => {
    try {
        const connectionId = req.params.connectionId;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const queues = await queueManager.listQueues(parseInt(connectionId), connection, {
            force: req.query.refresh === 'true'
        });
        const counts = await queueManager.getQueueCountsBulk(parseInt(connectionId), connection, queues);

        res.json(queues.map(name => ({ name, ...counts[name] })));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Throughput / processing time / backlog ETA for every queue in a connection
router.get('/:connectionId/throughput', async (req, res) => {
    try {
        const { connectionId } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const windowMs = parseWindowMs(req.query.window);
        // Live counts and states always; rates from the event stream for short
        // windows. The stream read is capped per queue, so on a busy queue it
        // covers minutes at most: longer windows average the sampler's stored
        // per-minute history instead, and say so in each queue's `window`.
        const liveMs = Math.min(windowMs, LIVE_WINDOW_MS);
        let stats = await queueManager.getThroughput(parseInt(connectionId), connection, {
            windowMs: liveMs,
            // Overview reads few entries per queue: a busy queue's stream is
            // large, and the rate math already narrows the effective window when
            // the sample is capped. Keeps the all-queues call to one light round
            // trip so it stays responsive on a slow link.
            maxEntries: 500,
        });

        let source = 'events';
        if (windowMs > LIVE_WINDOW_MS) {
            const history = metricsService.getThroughputHistory(parseInt(connectionId), windowMs);
            if (history.passes > 0) {
                source = 'history';
                stats = stats.map((q) => applyHistory(q, history.byQueue.get(q.name), {
                    windowMs, passes: history.passes, coverageMs: history.coverageMs,
                }));
            }
        }

        res.json({ windowMs, source, queues: stats, totals: buildTotals(stats) });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Throughput for a single queue, including a per-minute series for charting
router.get('/:connectionId/queues/:queueName/throughput', async (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const windowMs = parseWindowMs(req.query.window);
        const [stats] = await queueManager.getThroughput(parseInt(connectionId), connection, {
            queueNames: [queueName],
            windowMs,
            // Enough entries to draw the per-minute series without pulling a
            // large slice of the event stream over a possibly-slow link.
            maxEntries: 2000,
            includeSeries: true,
        });

        if (!stats) {
            return res.status(404).json({ error: 'Queue not found' });
        }

        res.json(stats);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// The small "last hour" line for every queue of a connection, in one request.
router.get('/:connectionId/sparklines', (req, res) => {
    try {
        const { connectionId } = req.params;
        const connection = db.prepare('SELECT id FROM connections WHERE id = ?').get(connectionId);
        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }
        const minutes = Math.min(Math.max(parseInt(req.query.minutes) || 60, 10), 360);
        const bucketMinutes = Math.min(Math.max(parseInt(req.query.bucket) || 2, 1), 30);
        res.json(metricsService.getSparklines(parseInt(connectionId), { minutes, bucketMinutes }));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Historical snapshots (backlog / throughput over time) from SQLite
router.get('/:connectionId/history', async (req, res) => {
    try {
        const { connectionId } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const hours = Math.min(Math.max(parseInt(req.query.hours) || 6, 1), 168);
        const bucketMinutes = Math.min(Math.max(parseInt(req.query.bucket) || 5, 1), 60);
        const queueName = req.query.queue || null;

        const series = metricsService.getHistory(parseInt(connectionId), {
            queueName,
            hours,
            bucketMinutes,
        });

        res.json({ queue: queueName, hours, bucketMinutes, series });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Locate a job by exact id across every queue in the connection
router.get('/:connectionId/job-lookup', async (req, res) => {
    try {
        const { connectionId } = req.params;
        const jobId = (req.query.id || '').trim();

        if (!jobId) {
            return res.status(400).json({ error: 'id query parameter is required' });
        }

        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);
        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const result = await queueManager.findJobById(parseInt(connectionId), connection, jobId);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Which workers are attached, per queue (single CLIENT LIST call)
router.get('/:connectionId/workers', async (req, res) => {
    try {
        const { connectionId } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const workers = await queueManager.getWorkers(parseInt(connectionId), connection);
        res.json(workers);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Duplicate-processing and out-of-order diagnostics for a queue
router.get('/:connectionId/queues/:queueName/duplicates', async (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const sampleSize = Math.min(Math.max(parseInt(req.query.sample) || 1000, 1), 5000);
        const resolved = await resolveQueueProfile(parseInt(connectionId), queueName, connection);
        const { profile, error } = withOverrides(resolved.profile, {
            dedupField: req.query.dedupField,
            entityField: req.query.entityField,
            topicField: req.query.topicField,
        });
        if (error) return res.status(400).json({ error });

        const analysis = await queueManager.getDuplicateAnalysis(
            parseInt(connectionId), queueName, connection, { sampleSize, profile }
        );
        res.json({ ...analysis, profileSource: resolved.source });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Field-level diff across a specific set of jobs (one order's events).
// Job ids come from the duplicate scan, so we fetch only those jobs.
router.post('/:connectionId/queues/:queueName/payload-diff', async (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const { jobIds } = req.body || {};

        if (!Array.isArray(jobIds) || jobIds.length === 0) {
            return res.status(400).json({ error: 'jobIds must be a non-empty array' });
        }

        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);
        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const resolved = await resolveQueueProfile(parseInt(connectionId), queueName, connection);
        const { profile, error } = withOverrides(resolved.profile, {
            significantFields: Array.isArray(req.body.significantFields) ? req.body.significantFields : undefined,
        });
        if (error) return res.status(400).json({ error });

        const result = await queueManager.getJobPayloadDiff(
            parseInt(connectionId), queueName, connection, jobIds, { profile }
        );
        res.json({ ...result, profileSource: resolved.source });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Diagnostic profile for one queue: what's in effect, the presets to pick
// from, and whether it was saved or auto-detected.
router.get('/:connectionId/queues/:queueName/profile', async (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);
        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }
        const resolved = await resolveQueueProfile(parseInt(connectionId), queueName, connection);
        res.json({
            ...resolved,
            presets: Object.fromEntries(Object.keys(PRESETS).map((name) => [name, presetProfile(name)])),
            presetLabels: Object.fromEntries(Object.entries(PRESETS).map(([name, p]) => [name, p.label])),
            fields: PROFILE_FIELDS,
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

router.put('/:connectionId/queues/:queueName/profile', (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const connection = db.prepare('SELECT id FROM connections WHERE id = ?').get(connectionId);
        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }
        const { profile, error } = normalizeProfile(req.body?.profile);
        if (error) return res.status(400).json({ error });

        db.prepare(`
            INSERT INTO queue_profiles (connection_id, queue_name, profile, updated_at)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT (connection_id, queue_name)
            DO UPDATE SET profile = excluded.profile, updated_at = CURRENT_TIMESTAMP
        `).run(connection.id, queueName, JSON.stringify(profile));

        logAudit(req.user.id, 'queue.profile.save', {
            connectionId: connection.id, queueName, preset: profile.preset,
            columns: profile.columns, historyDays: profile.historyDays,
        });
        res.json({ profile, source: 'saved' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Forget the saved profile; the queue goes back to auto-detection.
router.delete('/:connectionId/queues/:queueName/profile', (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        // Reset is about the diagnostic fields. The queue's picked columns and
        // history days are not part of a preset, so they stay.
        const row = db.prepare('SELECT profile FROM queue_profiles WHERE connection_id = ? AND queue_name = ?')
            .get(connectionId, queueName);
        let kept = null;
        try {
            const { profile: old } = row ? normalizeProfile(JSON.parse(row.profile)) : {};
            if (old && (old.columns.length > 0 || old.historyDays > 0)) {
                kept = { auto: true, columns: old.columns, historyDays: old.historyDays };
            }
        } catch { /* an unreadable row is simply removed */ }
        const result = kept
            ? db.prepare('UPDATE queue_profiles SET profile = ?, updated_at = CURRENT_TIMESTAMP WHERE connection_id = ? AND queue_name = ?')
                .run(JSON.stringify(kept), connectionId, queueName)
            : db.prepare('DELETE FROM queue_profiles WHERE connection_id = ? AND queue_name = ?')
                .run(connectionId, queueName);
        if (result.changes > 0) {
            logAudit(req.user.id, 'queue.profile.reset', { connectionId: Number(connectionId), queueName });
        }
        res.json({ success: true, removed: result.changes > 0 });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// --- Saved job history (services/JobHistory.js) --------------------------------

const HISTORY_STATUSES = new Set(['waiting', 'active', 'completed', 'failed', 'gone', 'open']);

// "hours" from the query, 1 hour to the longest history setting. Default: one day.
const historySince = (query) => {
    const hours = Math.min(Math.max(Number(query.hours) || 24, 1), MAX_HISTORY_DAYS * 24);
    return { hours, since: Date.now() - hours * 60 * 60 * 1000 };
};

// Jobs counted by one field's values, plus whether history is on for the queue.
router.get('/:connectionId/queues/:queueName/job-history', async (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);
        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }
        const { profile } = await resolveQueueProfile(connection.id, queueName, connection);
        const fields = [...profile.columns, NAME_FIELD];
        const field = typeof req.query.field === 'string' && req.query.field ? req.query.field : fields[0];
        const { hours, since } = historySince(req.query);
        const breakdown = jobHistory.breakdown(connection.id, queueName, field, { since });
        res.json({
            historyDays: profile.historyDays,
            fields,
            hours,
            status: jobHistory.status(connection.id, queueName),
            breakdown,
            summary: breakdownSummary({
                rows: breakdown.rows,
                total: breakdown.totals.total,
                label: breakdown.field === NAME_FIELD ? 'the job name' : breakdown.field,
                rangeText: rangeWords(hours),
            }),
        });
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
});

// The saved job rows behind one line of the breakdown.
router.get('/:connectionId/queues/:queueName/job-history/jobs', (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const connection = db.prepare('SELECT id FROM connections WHERE id = ?').get(connectionId);
        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }
        const { field, value, status, limit } = req.query;
        if (status && !HISTORY_STATUSES.has(status)) {
            return res.status(400).json({ error: 'Unknown status' });
        }
        const { since } = historySince(req.query);
        const hasValue = typeof field === 'string' && field !== '';
        res.json({
            jobs: jobHistory.listJobs(connection.id, queueName, {
                field,
                hasValue,
                // No "value" in the query means: the jobs that have no value.
                value: typeof value === 'string' ? value : null,
                status: status || undefined,
                since,
                limit,
            }),
        });
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
});

// Delete what was saved for this queue (the setting itself stays).
router.delete('/:connectionId/queues/:queueName/job-history', (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const connection = db.prepare('SELECT id FROM connections WHERE id = ?').get(connectionId);
        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }
        const removed = jobHistory.clear(connection.id, queueName);
        logAudit(req.user.id, 'queue.history.clear', { connectionId: connection.id, queueName, removed });
        res.json({ success: true, removed });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Failed jobs grouped by root cause
router.get('/:connectionId/queues/:queueName/failures', async (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const sampleSize = Math.min(Math.max(parseInt(req.query.sample) || 500, 1), 5000);
        const groups = await queueManager.getFailureGroups(
            parseInt(connectionId),
            queueName,
            connection,
            { sampleSize }
        );
        // What the team already knows about each cause.
        groups.groups = annotateGroups(parseInt(connectionId), queueName, groups.groups);
        res.json(groups);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Bulk retry: either an explicit id list or every failed job in the queue
router.post('/:connectionId/queues/:queueName/jobs/bulk-retry', async (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const { ids, all } = req.body || {};

        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);
        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        if (all === true) {
            const result = await queueManager.retryAllFailed(parseInt(connectionId), queueName, connection);
            logAudit(req.user.id, 'job.bulk-retry', {
                connectionId: Number(connectionId), queueName, scope: 'all-failed', retried: result.retried
            });
            return res.json(result);
        }

        const validation = validateIds(ids);
        if (validation.error) {
            return res.status(400).json({ error: validation.error });
        }

        const result = await queueManager.bulkJobAction(
            parseInt(connectionId), queueName, connection, 'retry', validation.ids
        );
        logAudit(req.user.id, 'job.bulk-retry', {
            connectionId: Number(connectionId), queueName, scope: 'ids',
            requested: result.requested, succeeded: result.succeeded
        });
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Bulk remove an explicit id list
router.post('/:connectionId/queues/:queueName/jobs/bulk-remove', async (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const validation = validateIds(req.body?.ids);
        if (validation.error) {
            return res.status(400).json({ error: validation.error });
        }

        const result = await queueManager.bulkJobAction(
            parseInt(connectionId), queueName, connection, 'remove', validation.ids
        );
        logAudit(req.user.id, 'job.bulk-remove', {
            connectionId: Number(connectionId), queueName,
            requested: result.requested, succeeded: result.succeeded
        });
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get queue details and counts
router.get('/:connectionId/queues/:queueName', async (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const counts = await queueManager.getQueueCounts(parseInt(connectionId), queueName, connection);
        res.json({ name: queueName, ...counts });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get jobs from queue
router.get('/:connectionId/queues/:queueName/jobs', async (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const { state = 'waiting', start = '0', end = '24', search = '' } = req.query;

        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const jobs = await queueManager.getJobs(
            parseInt(connectionId),
            queueName,
            connection,
            state,
            parseInt(start),
            parseInt(end),
            search
        );

        res.json(jobs);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get single job
router.get('/:connectionId/queues/:queueName/jobs/:jobId', async (req, res) => {
    try {
        const { connectionId, queueName, jobId } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const job = await queueManager.getJob(parseInt(connectionId), queueName, connection, jobId);
        res.json(job);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Job routes share this: load the connection, run, map service errors that
// carry a status (404 not found, 409 wrong state) to that status.
const jobRoute = (handler) => async (req, res) => {
    try {
        const { connectionId } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);
        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }
        const result = await handler(req, parseInt(connectionId), connection);
        res.json(result);
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
};

// Everything the job inspector shows except logs and flow: state, lock,
// timeline from the events stream, attempts with their errors.
router.get('/:connectionId/queues/:queueName/jobs/:jobId/inspect', jobRoute(async (req, id, connection) => {
    const detail = await queueManager.inspectJob(id, req.params.queueName, connection, req.params.jobId);
    const known = detail.job?.state === 'failed' ? noteForReason(id, req.params.queueName, detail.job.failedReason) : null;
    return { ...detail, known, retry: adviceWithNote(detail.retry, known) };
}));

// job.log() lines. ?tail=1 returns the last `limit` lines; otherwise paged by start.
router.get('/:connectionId/queues/:queueName/jobs/:jobId/logs', jobRoute((req, id, connection) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 200, 1), 1000);
    const start = Math.max(parseInt(req.query.start) || 0, 0);
    const tail = req.query.tail === '1' || req.query.tail === 'true';
    return queueManager.getJobLogs(id, req.params.queueName, connection, req.params.jobId,
        { start, end: start + limit - 1, tail });
}));

// Parent chain and children of a flow job.
router.get('/:connectionId/queues/:queueName/jobs/:jobId/flow', jobRoute((req, id, connection) =>
    queueManager.getJobFlow(id, req.params.queueName, connection, req.params.jobId)
));

// Retry a failed or completed job.
router.post('/:connectionId/queues/:queueName/jobs/:jobId/retry', jobRoute(async (req, id, connection) => {
    const { queueName, jobId } = req.params;
    const result = await queueManager.retryJobAnyState(id, queueName, connection, jobId);
    logAudit(req.user.id, 'job.retry', { connectionId: id, queueName, jobId, from: result.from });
    return result;
}));

// Remove a job. Children are removed too unless ?removeChildren=false.
router.delete('/:connectionId/queues/:queueName/jobs/:jobId', jobRoute(async (req, id, connection) => {
    const { queueName, jobId } = req.params;
    const removeChildren = req.query.removeChildren !== 'false';
    const result = await queueManager.removeJobWithOptions(id, queueName, connection, jobId, { removeChildren });
    logAudit(req.user.id, 'job.remove', { connectionId: id, queueName, jobId, removeChildren });
    return result;
}));

// Reschedule a delayed job: { delayMs } from now.
router.post('/:connectionId/queues/:queueName/jobs/:jobId/delay', jobRoute(async (req, id, connection) => {
    const { queueName, jobId } = req.params;
    const delayMs = Number(req.body?.delayMs);
    if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 365 * 24 * 3600 * 1000) {
        throw Object.assign(new Error('delayMs must be a number of milliseconds between 0 and one year'), { status: 400 });
    }
    const result = await queueManager.changeJobDelay(id, queueName, connection, jobId, Math.round(delayMs));
    logAudit(req.user.id, 'job.delay', { connectionId: id, queueName, jobId, delayMs: Math.round(delayMs) });
    return result;
}));

// Replace job.data: { data }.
router.put('/:connectionId/queues/:queueName/jobs/:jobId/data', jobRoute(async (req, id, connection) => {
    const { queueName, jobId } = req.params;
    if (!req.body || !Object.hasOwn(req.body, 'data')) {
        throw Object.assign(new Error('Send { "data": ... }'), { status: 400 });
    }
    const result = await queueManager.updateJobData(id, queueName, connection, jobId, req.body.data);
    logAudit(req.user.id, 'job.update-data', { connectionId: id, queueName, jobId });
    return result;
}));

// Add a copy of the job (same name, data and options, new id).
router.post('/:connectionId/queues/:queueName/jobs/:jobId/duplicate', jobRoute(async (req, id, connection) => {
    const { queueName, jobId } = req.params;
    const result = await queueManager.duplicateJob(id, queueName, connection, jobId);
    logAudit(req.user.id, 'job.duplicate', { connectionId: id, queueName, jobId, newJobId: result.id });
    return result;
}));

// Promote job
router.post('/:connectionId/queues/:queueName/jobs/:jobId/promote', async (req, res) => {
    try {
        const { connectionId, queueName, jobId } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const result = await queueManager.promoteJob(parseInt(connectionId), queueName, connection, jobId);
        logAudit(req.user.id, 'job.promote', { connectionId: Number(connectionId), queueName, jobId });
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// --- queue debugging ---------------------------------------------------------

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
const FIELD_PATH_RE = /^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/;
const SEARCHABLE_STATES = new Set(['waiting', 'active', 'completed', 'failed', 'delayed', 'prioritized', 'waiting-children']);

// Why jobs aren't moving: pause, workers, locks, stalls, concurrency, rate limit.
router.get('/:connectionId/queues/:queueName/health', jobRoute((req, id, connection) =>
    queueManager.getQueueHealth(id, req.params.queueName, connection)
));

// Global concurrency / rate limit. { concurrency: n | null, rateLimit: { max, durationMs } | null };
// a key left out is left alone, null removes it.
router.put('/:connectionId/queues/:queueName/limits', jobRoute(async (req, id, connection) => {
    const { concurrency, rateLimit } = req.body || {};
    if (concurrency !== undefined && concurrency !== null && !(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 100000)) {
        throw badRequest('concurrency must be a whole number from 1 to 100000, or null to remove it');
    }
    if (rateLimit !== undefined && rateLimit !== null) {
        const { max, durationMs } = rateLimit;
        if (!Number.isInteger(max) || max < 1 || !Number.isInteger(durationMs) || durationMs < 1 || durationMs > 24 * 3600000) {
            throw badRequest('rateLimit needs whole numbers: max >= 1 and durationMs from 1 to 86400000, or null to remove it');
        }
    }
    const result = await queueManager.setQueueLimits(id, req.params.queueName, connection, { concurrency, rateLimit });
    logAudit(req.user.id, 'queue.limits', { connectionId: id, queueName: req.params.queueName, concurrency, rateLimit });
    return result;
}));

// Reset the current rate-limit window so waiting jobs can start now.
router.delete('/:connectionId/queues/:queueName/rate-limit-window', jobRoute(async (req, id, connection) => {
    const result = await queueManager.clearRateLimitWindow(id, req.params.queueName, connection);
    logAudit(req.user.id, 'queue.rate-limit.clear', { connectionId: id, queueName: req.params.queueName });
    return result;
}));

router.get('/:connectionId/queues/:queueName/schedulers', jobRoute((req, id, connection) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 200, 1), 1000);
    return queueManager.getSchedulers(id, req.params.queueName, connection, { limit });
}));

router.delete('/:connectionId/queues/:queueName/schedulers/:key', jobRoute(async (req, id, connection) => {
    const { queueName, key } = req.params;
    const result = await queueManager.removeScheduler(id, queueName, connection, key);
    logAudit(req.user.id, 'queue.scheduler.remove', { connectionId: id, queueName, key });
    return result;
}));

// One keyspace scan per connection is shared for a minute; ?refresh=true rescans.
router.get('/:connectionId/queues/:queueName/dedup', jobRoute((req, id, connection) =>
    queueManager.getDedupKeys(id, req.params.queueName, connection, { force: req.query.refresh === 'true' })
));

// Release a deduplication id so the next add with it is accepted.
router.delete('/:connectionId/queues/:queueName/dedup/:dedupId', jobRoute(async (req, id, connection) => {
    const { queueName, dedupId } = req.params;
    const result = await queueManager.releaseDedupKey(id, queueName, connection, dedupId);
    logAudit(req.user.id, 'queue.dedup.release', { connectionId: id, queueName, dedupId });
    return result;
}));

// Failures over time by cause. ?hours=24&buckets=24
router.get('/:connectionId/queues/:queueName/failure-trends', jobRoute((req, id, connection) => {
    const hours = Math.min(Math.max(Number(req.query.hours) || 24, 1), 24 * 30);
    const buckets = Math.min(Math.max(parseInt(req.query.buckets) || 24, 4), 96);
    return queueManager.getFailureTrends(id, req.params.queueName, connection, { windowMs: hours * 3600000, buckets });
}));

// Find jobs by one field of their data: { states, path, op, value }.
router.post('/:connectionId/queues/:queueName/payload-search', jobRoute((req, id, connection) => {
    const { states = ['waiting', 'active', 'delayed', 'failed', 'completed'], path, op = 'eq', value = '' } = req.body || {};
    if (!Array.isArray(states) || states.length === 0 || !states.every((st) => SEARCHABLE_STATES.has(st))) {
        throw badRequest(`states must be a list of: ${[...SEARCHABLE_STATES].join(', ')}`);
    }
    if (typeof path !== 'string' || !(path === '@name' || FIELD_PATH_RE.test(path.trim()))) {
        throw badRequest('path must be a dotted field path into job data (e.g. user.id), or @name');
    }
    if (!SEARCH_OPS.includes(op)) throw badRequest(`op must be one of: ${SEARCH_OPS.join(', ')}`);
    if (['eq', 'neq', 'contains', 'starts', 'gt', 'lt'].includes(op) && String(value) === '') {
        throw badRequest('value is required for this operator');
    }
    const maxScan = Math.min(Math.max(parseInt(req.body?.maxScan) || 20000, 100), 100000);
    return queueManager.searchJobPayloads(id, req.params.queueName, connection, {
        states: [...new Set(states)], path: path.trim(), op, value: String(value), maxScan,
    });
}));

// Pause queue
router.post('/:connectionId/queues/:queueName/pause', async (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const result = await queueManager.pauseQueue(parseInt(connectionId), queueName, connection);
        logAudit(req.user.id, 'queue.pause', { connectionId: Number(connectionId), queueName });
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Resume queue
router.post('/:connectionId/queues/:queueName/resume', async (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const result = await queueManager.resumeQueue(parseInt(connectionId), queueName, connection);
        logAudit(req.user.id, 'queue.resume', { connectionId: Number(connectionId), queueName });
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Whole-queue destructive operations (empty, clean-all) must echo the queue
// name back in the body. The UI does this after its confirm dialog; anything
// else calling the API (a stray script, a replayed request, a typo'd queue in
// the URL) is refused instead of wiping a queue.
function requireQueueConfirmation(req, res) {
    if (req.body?.confirmQueueName !== req.params.queueName) {
        res.status(400).json({
            error: 'Confirmation required: send { "confirmQueueName": "<queue name>" } matching the queue in the URL.',
        });
        return false;
    }
    return true;
}

// Job states BullMQ's Queue.clean() accepts.
const CLEANABLE_TYPES = new Set(['completed', 'failed', 'delayed', 'wait', 'waiting', 'active', 'paused', 'prioritized']);

// Clean queue
router.post('/:connectionId/queues/:queueName/clean', async (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        const { grace = 0, limit = 0, type = 'completed' } = req.body || {};

        if (!CLEANABLE_TYPES.has(type)) {
            return res.status(400).json({ error: `Invalid job type "${type}"` });
        }
        const graceMs = parseInt(grace, 10);
        const maxJobs = parseInt(limit, 10);
        if (!Number.isInteger(graceMs) || graceMs < 0 || !Number.isInteger(maxJobs) || maxJobs < 0) {
            return res.status(400).json({ error: 'grace and limit must be non-negative integers' });
        }
        // limit 0 means "every job of this type": treat it like emptying.
        if (maxJobs === 0 && !requireQueueConfirmation(req, res)) return;

        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const result = await queueManager.cleanQueue(
            parseInt(connectionId),
            queueName,
            connection,
            graceMs,
            maxJobs,
            type
        );
        logAudit(req.user.id, 'queue.clean', {
            connectionId: Number(connectionId), queueName, type, grace: graceMs, limit: maxJobs, cleaned: result.cleaned
        });
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Empty queue (drain)
router.post('/:connectionId/queues/:queueName/empty', async (req, res) => {
    try {
        const { connectionId, queueName } = req.params;
        if (!requireQueueConfirmation(req, res)) return;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const result = await queueManager.emptyQueue(parseInt(connectionId), queueName, connection);
        logAudit(req.user.id, 'queue.empty', { connectionId: Number(connectionId), queueName });
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get Redis server info
router.get('/:connectionId/redis-info', async (req, res) => {
    try {
        const { connectionId } = req.params;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const info = await queueManager.getRedisInfo(parseInt(connectionId), connection);
        res.json(info);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

export default router;
