// Who may call what. Every /api route is listed here with the lowest role that
// may call it and whether it changes data in Redis. Anything not listed is
// treated as admin-only (fail closed), and a test fails if a route is missing.
//
// Roles, lowest first:
//   viewer    read everything a connection exposes
//   operator  + act on jobs and queues (retry, remove, pause, clean, ...)
//   admin     + connections, alert/SLO/profile settings, users, audit log,
//               the Prometheus token
// `self` routes are open to any signed-in user (their own sessions/password).
// `redisWrite` routes are refused on a read-only connection, for every role.
// Pure: no database, so it is unit-tested.

export const ROLES = ['viewer', 'operator', 'admin'];
const RANK = { viewer: 1, operator: 2, admin: 3 };

const C = ':connectionId';
const Q = `/api/${C}/queues/:queueName`;
const J = `${Q}/jobs/:jobId`;

// [method, path, minimum role, { redisWrite }]
export const POLICY = [
    // Own account
    ['GET', '/api/auth/me', 'self'],
    ['POST', '/api/auth/change-password', 'self'],
    ['POST', '/api/auth/logout', 'self'],
    ['GET', '/api/sessions', 'self'],
    ['DELETE', '/api/sessions/:sessionId', 'self'],
    ['DELETE', '/api/sessions/all-other/sessions', 'self'],

    // Users and audit
    ['GET', '/api/users', 'admin'],
    ['POST', '/api/users', 'admin'],
    ['PUT', '/api/users/:id', 'admin'],
    ['DELETE', '/api/users/:id', 'admin'],
    ['GET', '/api/audit-logs', 'admin'],

    // Connections. Testing an unsaved config dials an arbitrary host: admin.
    ['GET', '/api/connections', 'viewer'],
    ['GET', '/api/connections/:id', 'viewer'],
    ['POST', '/api/connections', 'admin'],
    ['PUT', '/api/connections/:id', 'admin'],
    ['DELETE', '/api/connections/:id', 'admin'],
    ['POST', '/api/connections/:id/test', 'viewer'],
    ['POST', '/api/connections/test', 'admin'],

    // Reading queues and jobs
    ['GET', `/api/${C}/jobs/:state`, 'viewer'],
    ['GET', `/api/${C}/queues`, 'viewer'],
    ['GET', `/api/${C}/queue-stats`, 'viewer'],
    ['GET', `/api/${C}/throughput`, 'viewer'],
    ['GET', `${Q}/throughput`, 'viewer'],
    ['GET', `/api/${C}/history`, 'viewer'],
    ['GET', `/api/${C}/sparklines`, 'viewer'],
    ['GET', `/api/${C}/job-lookup`, 'viewer'],
    ['GET', `/api/${C}/workers`, 'viewer'],
    ['GET', `/api/${C}/redis-info`, 'viewer'],
    ['GET', `${Q}/duplicates`, 'viewer'],
    ['POST', `${Q}/payload-diff`, 'viewer'],
    ['GET', `${Q}/profile`, 'viewer'],
    ['GET', `${Q}/job-history`, 'viewer'],
    ['GET', `${Q}/job-history/jobs`, 'viewer'],
    ['GET', `${Q}/failures`, 'viewer'],
    ['GET', Q, 'viewer'],
    ['GET', `${Q}/jobs`, 'viewer'],
    ['GET', J, 'viewer'],
    ['GET', `${J}/inspect`, 'viewer'],
    ['GET', `${J}/logs`, 'viewer'],
    ['GET', `${J}/flow`, 'viewer'],
    ['GET', `${Q}/health`, 'viewer'],
    ['GET', `${Q}/schedulers`, 'viewer'],
    ['GET', `${Q}/dedup`, 'viewer'],
    ['GET', `${Q}/failure-trends`, 'viewer'],
    ['POST', `${Q}/payload-search`, 'viewer'],
    ['GET', `${Q}/metrics`, 'viewer'],
    ['GET', `/api/${C}/slos`, 'viewer'],

    // Changing Redis
    ['POST', `${Q}/jobs/bulk-retry`, 'operator', { redisWrite: true }],
    ['POST', `${Q}/jobs/bulk-remove`, 'operator', { redisWrite: true }],
    ['POST', `${J}/retry`, 'operator', { redisWrite: true }],
    ['DELETE', J, 'operator', { redisWrite: true }],
    ['POST', `${J}/delay`, 'operator', { redisWrite: true }],
    ['PUT', `${J}/data`, 'operator', { redisWrite: true }],
    ['POST', `${J}/duplicate`, 'operator', { redisWrite: true }],
    ['POST', `${J}/promote`, 'operator', { redisWrite: true }],
    ['POST', `${Q}/pause`, 'operator', { redisWrite: true }],
    ['POST', `${Q}/resume`, 'operator', { redisWrite: true }],
    ['POST', `${Q}/clean`, 'operator', { redisWrite: true }],
    ['POST', `${Q}/empty`, 'operator', { redisWrite: true }],
    ['DELETE', `${Q}/rate-limit-window`, 'operator', { redisWrite: true }],
    ['DELETE', `${Q}/schedulers/:key`, 'operator', { redisWrite: true }],
    ['DELETE', `${Q}/dedup/:dedupId`, 'operator', { redisWrite: true }],
    // Queue-wide limits change how every worker behaves: admin.
    ['PUT', `${Q}/limits`, 'admin', { redisWrite: true }],

    // Dashboard settings (SQLite only)
    ['PUT', `${Q}/profile`, 'admin'],
    ['DELETE', `${Q}/profile`, 'admin'],
    ['DELETE', `${Q}/job-history`, 'admin'],
    ['GET', `/api/${C}/alerts`, 'viewer'],
    ['PUT', `/api/${C}/alerts`, 'admin'],
    ['POST', `/api/${C}/alerts/test`, 'admin'],
    ['POST', `/api/${C}/slos`, 'admin'],
    ['PUT', `/api/${C}/slos/:ruleId`, 'admin'],
    ['DELETE', `/api/${C}/slos/:ruleId`, 'admin'],
    ['POST', `/api/${C}/slos/:ruleId/test`, 'admin'],
    // Notes about failure causes: the dashboard's own data, not Redis.
    ['GET', `/api/${C}/known-causes`, 'viewer'],
    ['POST', `/api/${C}/known-causes`, 'operator'],
    ['DELETE', `/api/${C}/known-causes/:noteId`, 'operator'],
    ['GET', '/api/metrics-endpoint', 'admin'],
    ['POST', '/api/metrics-endpoint/token', 'admin'],
    ['DELETE', '/api/metrics-endpoint/token', 'admin'],
    // Keys for AI agents (/mcp). The /mcp endpoint itself is not under /api:
    // it is authorised by the key, in server/mcp/router.js.
    ['GET', '/api/agent-keys', 'admin'],
    ['POST', '/api/agent-keys', 'admin'],
    ['DELETE', '/api/agent-keys/:id', 'admin'],
    // What agents asked for. Deciding needs the role that may do the action by
    // hand. The connection is not in the path, so a read-only connection is
    // refused inside the service (and again by the read-only guard).
    ['GET', '/api/agent-requests', 'viewer'],
    ['GET', '/api/agent-requests/count', 'viewer'],
    ['POST', '/api/agent-requests/:id/approve', 'operator'],
    ['POST', '/api/agent-requests/:id/reject', 'operator'],
];

// Literal segments must match exactly; ":name" matches one non-empty segment.
// More literal segments win, so /connections/test beats /connections/:id.
function compile([method, path, role, opts = {}]) {
    const parts = path.split('/').filter(Boolean);
    return {
        method, path, role, redisWrite: Boolean(opts.redisWrite), parts,
        literals: parts.filter((p) => !p.startsWith(':')).length,
    };
}
const COMPILED = POLICY.map(compile);

export function matchPolicy(method, pathname) {
    const segs = pathname.split('/').filter(Boolean).map((s) => {
        try { return decodeURIComponent(s); } catch { return s; }
    });
    let best = null;
    for (const rule of COMPILED) {
        if (rule.method !== method || rule.parts.length !== segs.length) continue;
        const params = {};
        let ok = true;
        for (let i = 0; i < segs.length; i++) {
            const p = rule.parts[i];
            if (p.startsWith(':')) params[p.slice(1)] = segs[i];
            else if (p !== segs[i]) { ok = false; break; }
        }
        if (ok && (!best || rule.literals > best.rule.literals)) best = { rule, params };
    }
    return best;
}

export function hasRole(userRole, required) {
    if (required === 'self') return Boolean(RANK[userRole]);
    return (RANK[userRole] || 0) >= (RANK[required] || Infinity);
}

// Decide one request. isReadOnly(connectionId) says whether a connection is
// read-only. Returns { allow: true } or { allow: false, status, error }.
export function authorize({ method, path, role, isReadOnly }) {
    const verb = method === 'HEAD' ? 'GET' : method;
    const match = matchPolicy(verb, path);
    const required = match ? match.rule.role : 'admin';
    if (!hasRole(role, required)) {
        return {
            allow: false,
            status: 403,
            error: match ? `This needs the ${required} role (you are ${role || 'not signed in'})` : 'Not allowed',
        };
    }
    if (match?.rule.redisWrite && match.params.connectionId && isReadOnly(match.params.connectionId)) {
        return { allow: false, status: 403, error: 'This connection is read-only: changes to its Redis are disabled' };
    }
    return { allow: true, match };
}
