// Actions an AI agent asked for, waiting for a person.
//
// The agent's part ends when the request is stored. Approval happens in the
// dashboard, by a signed-in operator or admin, and the dashboard runs exactly
// the stored action. We do not rely on the AI client to ask its user: many
// clients run tools without asking.
//
// What the person sees is worked out HERE from Redis (how many jobs, in which
// state, failing why), not taken from the agent. The agent's `reason` is shown
// as its own words and nothing more.
import { normalizeFailureReason } from './queue/failureReason.js';
import { maskText } from '../mcp/redact.js';

export const ACTIONS = {
    retry_jobs: { needsJobs: true, destructive: false },
    remove_jobs: { needsJobs: true, destructive: true },
    pause_queue: { needsJobs: false, destructive: false },
    resume_queue: { needsJobs: false, destructive: false },
};
export const MAX_JOBS = 100;
export const MAX_PENDING_PER_KEY = 20;
export const TTL_MS = 24 * 60 * 60 * 1000;
const REASON_MIN = 10;
const REASON_MAX = 500;

// status: pending -> rejected | expired | running -> executed | failed
export class RequestError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}
const refuse = (status, message) => { throw new RequestError(status, message); };

// One line a person can read, e.g. "Retry 9 failed jobs in orders".
export function describeAction(action, queue, count = 0) {
    const jobs = `${count} job${count === 1 ? '' : 's'}`;
    switch (action) {
        case 'retry_jobs': return `Retry ${jobs} in ${queue}`;
        case 'remove_jobs': return `Permanently delete ${jobs} from ${queue}`;
        case 'pause_queue': return `Pause ${queue}`;
        case 'resume_queue': return `Resume ${queue}`;
        default: return `${action} on ${queue}`;
    }
}

// Server-side facts about the jobs a request names. Pure.
export function summarizeJobs(jobs) {
    const causes = new Map();
    let found = 0; let failed = 0; let unlikely = 0;
    const names = new Set();
    for (const j of jobs) {
        if (!j.exists) continue;
        found += 1;
        if (j.name) names.add(j.name);
        if (!j.failed) continue;
        failed += 1;
        if (j.retry?.verdict === 'unlikely') unlikely += 1;
        const key = normalizeFailureReason(j.reason);
        const c = causes.get(key) || { cause: key, count: 0, retry: j.retry ?? null };
        c.count += 1;
        causes.set(key, c);
    }
    return {
        requested: jobs.length,
        found,
        missing: jobs.length - found,
        failed,
        notFailed: found - failed,
        retryUnlikely: unlikely,
        jobNames: [...names].slice(0, 5),
        causes: [...causes.values()].sort((a, b) => b.count - a.count).slice(0, 8)
            .map((c) => ({ ...c, cause: maskText(c.cause, 300) })),
    };
}

export function cleanJobIds(jobIds) {
    if (!Array.isArray(jobIds) || jobIds.length === 0) refuse(400, 'jobIds must be a non-empty list of job ids.');
    const ids = [...new Set(jobIds.map((id) => (typeof id === 'string' || typeof id === 'number' ? String(id).trim() : '')))];
    if (ids.some((id) => !id || id.length > 200)) refuse(400, 'Every job id must be a non-empty string of at most 200 characters.');
    if (ids.length > MAX_JOBS) refuse(400, `At most ${MAX_JOBS} jobs per request. Ask for one failure cause at a time.`);
    return ids;
}

/**
 * @param {object} deps
 * @param {import('better-sqlite3').Database} deps.db
 * @param {object} deps.queueManager
 * @param {(userId: number|null, action: string, details: object) => void} deps.audit
 */
export function createAgentRequests({ db, queueManager, audit }) {
    const parse = (text, fallback = null) => { try { return JSON.parse(text); } catch { return fallback; } };
    const expire = (now) => db.prepare("UPDATE agent_requests SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?").run(now);
    const loadConnection = (id) => db.prepare('SELECT * FROM connections WHERE id = ?').get(id);

    const toPublic = (row) => {
        const params = parse(row.params, {});
        const count = Array.isArray(params.jobIds) ? params.jobIds.length : 0;
        return {
            id: row.id,
            agent: row.agent_name,
            keyId: row.key_id,
            connectionId: row.connection_id,
            connectionName: row.connection_name ?? null,
            queue: row.queue_name,
            action: row.action,
            destructive: Boolean(ACTIONS[row.action]?.destructive),
            summary: describeAction(row.action, row.queue_name, count),
            jobIds: params.jobIds ?? null,
            reason: row.reason,
            preview: parse(row.preview),
            status: row.status,
            createdAt: row.created_at,
            expiresAt: row.expires_at,
            decidedBy: row.decided_by_name ?? null,
            decidedAt: row.decided_at,
            result: parse(row.result),
        };
    };
    const SELECT = `SELECT r.*, c.name AS connection_name, u.username AS decided_by_name
        FROM agent_requests r LEFT JOIN connections c ON c.id = r.connection_id LEFT JOIN users u ON u.id = r.decided_by`;
    const get = (id) => db.prepare(`${SELECT} WHERE r.id = ?`).get(id);

    return {
        // Called from the agent tool. `connection` is already checked against the key.
        async create({ agent, connection, queue, action, jobIds, reason }, now = Date.now()) {
            const spec = ACTIONS[action];
            if (!spec) refuse(400, `action must be one of: ${Object.keys(ACTIONS).join(', ')}.`);
            if (typeof queue !== 'string' || !queue || queue.length > 300) refuse(400, 'queue is required.');
            const why = typeof reason === 'string' ? reason.trim() : '';
            if (why.length < REASON_MIN || why.length > REASON_MAX) {
                refuse(400, `reason is required: ${REASON_MIN} to ${REASON_MAX} characters saying why this action is right. A person reads it before approving.`);
            }
            if (Number(connection.read_only) === 1) {
                refuse(409, `Connection ${connection.id} is read-only: nothing on it can be changed, so there is nothing to ask for.`);
            }
            expire(now);
            const pending = db.prepare("SELECT COUNT(*) AS n FROM agent_requests WHERE key_id = ? AND status = 'pending'").get(agent.id).n;
            if (pending >= MAX_PENDING_PER_KEY) {
                refuse(429, `This key already has ${pending} requests waiting for a person. Wait for those to be decided.`);
            }

            let params = {};
            let preview = null;
            if (spec.needsJobs) {
                const ids = cleanJobIds(jobIds);
                preview = summarizeJobs(await queueManager.previewJobs(connection.id, queue, connection, ids));
                if (preview.found === 0) refuse(404, `None of those ${ids.length} job ids exist in queue ${queue}.`);
                if (action === 'retry_jobs' && preview.failed === 0) {
                    refuse(409, `None of those jobs is failed, so there is nothing to retry in queue ${queue}.`);
                }
                params = { jobIds: ids };
            } else if (jobIds !== undefined) {
                refuse(400, `${action} takes no jobIds.`);
            }

            const id = Number(db.prepare(`INSERT INTO agent_requests
                (key_id, agent_name, connection_id, queue_name, action, params, reason, preview, status, created_at, expires_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
                .run(agent.id, agent.name, connection.id, queue, action, JSON.stringify(params), why,
                    preview ? JSON.stringify(preview) : null, now, now + TTL_MS).lastInsertRowid);
            audit(null, 'agent.request.create', { requestId: id, agent: agent.name, keyId: agent.id, connectionId: connection.id, queue, action, jobs: params.jobIds?.length });
            return toPublic(get(id));
        },

        // An agent may only read its own key's requests.
        getForAgent(agent, id, now = Date.now()) {
            expire(now);
            const row = get(id);
            if (!row || row.key_id !== agent.id) refuse(404, `Request ${id} was not found for this key.`);
            return toPublic(row);
        },

        list({ status = 'all', limit = 50 } = {}, now = Date.now()) {
            expire(now);
            const rows = status === 'pending'
                ? db.prepare(`${SELECT} WHERE r.status = 'pending' ORDER BY r.id DESC LIMIT ?`).all(limit)
                : db.prepare(`${SELECT} ORDER BY (r.status = 'pending') DESC, r.id DESC LIMIT ?`).all(limit);
            return rows.map(toPublic);
        },

        pendingCount(now = Date.now()) {
            expire(now);
            return db.prepare("SELECT COUNT(*) AS n FROM agent_requests WHERE status = 'pending'").get().n;
        },

        reject(id, user, now = Date.now()) {
            expire(now);
            const done = db.prepare("UPDATE agent_requests SET status = 'rejected', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
                .run(user.id, now, id).changes;
            const row = get(id);
            if (!row) refuse(404, 'Request not found');
            if (!done) refuse(409, `This request is already ${row.status}.`);
            audit(user.id, 'agent.request.reject', { requestId: row.id, agent: row.agent_name, queue: row.queue_name, action: row.action });
            return toPublic(row);
        },

        // Runs exactly what was stored, once. The status flip is the lock: a
        // second approval (a double click, two people) finds nothing pending.
        async approve(id, user, now = Date.now()) {
            expire(now);
            const before = get(id);
            if (!before) refuse(404, 'Request not found');
            if (before.status !== 'pending') refuse(409, `This request is already ${before.status}.`);
            const connection = loadConnection(before.connection_id);
            if (!connection) refuse(409, 'The connection this request is for no longer exists. Reject it instead.');
            if (Number(connection.read_only) === 1) refuse(409, 'This connection is read-only now, so the action cannot run. Reject the request, or make the connection writable first.');

            const claimed = db.prepare("UPDATE agent_requests SET status = 'running', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
                .run(user.id, now, id).changes;
            if (!claimed) refuse(409, 'This request was just decided by someone else.');

            const params = parse(before.params, {});
            let status = 'executed';
            let result;
            try {
                if (before.action === 'retry_jobs') result = await queueManager.bulkJobAction(connection.id, before.queue_name, connection, 'retry', params.jobIds);
                else if (before.action === 'remove_jobs') result = await queueManager.bulkJobAction(connection.id, before.queue_name, connection, 'remove', params.jobIds);
                else if (before.action === 'pause_queue') result = await queueManager.pauseQueue(connection.id, before.queue_name, connection);
                else if (before.action === 'resume_queue') result = await queueManager.resumeQueue(connection.id, before.queue_name, connection);
                else throw new Error(`Unknown action ${before.action}`);
                // Keep the outcome small and free of payload text.
                if (result && Array.isArray(result.failed)) {
                    result = { requested: result.requested, succeeded: result.succeeded, failed: result.failed.slice(0, 20).map((f) => ({ id: f.id, error: maskText(String(f.error), 200) })) };
                }
            } catch (error) {
                status = 'failed';
                result = { error: maskText(String(error.message), 300) };
            }
            db.prepare('UPDATE agent_requests SET status = ?, result = ? WHERE id = ?').run(status, JSON.stringify(result ?? null), id);
            audit(user.id, 'agent.request.approve', {
                requestId: id, agent: before.agent_name, connectionId: connection.id, queue: before.queue_name, action: before.action,
                jobs: params.jobIds?.length, outcome: status,
            });
            return toPublic(get(id));
        },
    };
}
