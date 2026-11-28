import { BASE } from './base';

const API_BASE = `${BASE}/api`;

const getHeaders = () => {
    const token = localStorage.getItem('token');
    return {
        'Content-Type': 'application/json',
        ...(token && { Authorization: `Bearer ${token}` }),
    };
};

// Decode the (untrusted) JWT payload to surface the current user in the UI.
// This is for display only; the server remains the source of truth.
export const getCurrentUser = () => {
    const token = localStorage.getItem('token');
    if (!token) return null;
    try {
        const payload = JSON.parse(atob(token.split('.')[1]));
        return { id: payload.id, username: payload.username };
    } catch {
        return null;
    }
};

// Wrapper to handle 401 responses globally, with a request timeout so a slow
// or congested backend surfaces as an error instead of an endless spinner.
const fetchWithAuth = async (url, options = {}) => {
    const { timeoutMs = 30000, ...rest } = options;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response;
    try {
        response = await fetch(url, { ...rest, signal: controller.signal });
    } catch (err) {
        if (err.name === 'AbortError') {
            throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }

    // Check for 401 Unauthorized
    if (response.status === 401) {
        // Clear token from localStorage
        localStorage.removeItem('token');

        // Redirect to login page
        window.location.href = `${BASE}/login`;

        // Throw error to prevent further processing
        throw new Error('Unauthorized - Session expired');
    }

    return response;
};

// Single-job endpoints. Ids and queue names are URL-encoded (custom job ids
// may hold "/" or "#"), and a non-2xx answer throws with the server's message.
const jobRequest = async (connectionId, queueName, jobId, suffix, options, fallbackError) => {
    const url = `${API_BASE}/${connectionId}/queues/${encodeURIComponent(queueName)}/jobs/${encodeURIComponent(jobId)}${suffix}`;
    const res = await fetchWithAuth(url, { ...options, headers: getHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `${fallbackError} (${res.status})`);
    return data;
};

// Queue-level endpoints, same error handling as jobRequest.
const queueRequest = async (connectionId, queueName, suffix, options, fallbackError) => {
    const url = `${API_BASE}/${connectionId}/queues/${encodeURIComponent(queueName)}${suffix}`;
    const res = await fetchWithAuth(url, { ...options, headers: getHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `${fallbackError} (${res.status})`);
    return data;
};

// JSON request to any /api path; throws with the server's message.
const apiRequest = async (path, options = {}, fallbackError = 'Request failed') => {
    const res = await fetchWithAuth(`${API_BASE}${path}`, { ...options, headers: getHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `${fallbackError} (${res.status})`);
    return data;
};

export const api = {
    // Auth options, current user, users (admin)
    getAuthOptions: () => fetch(`${API_BASE}/auth/options`).then((r) => r.json()),
    getMe: () => apiRequest('/auth/me', {}, 'Could not load your account'),
    changePassword: (currentPassword, newPassword) =>
        apiRequest('/auth/change-password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) }, 'Could not change password'),
    getUsers: () => apiRequest('/users', {}, 'Could not load users'),
    createUser: (user) => apiRequest('/users', { method: 'POST', body: JSON.stringify(user) }, 'Could not create user'),
    updateUser: (id, changes) => apiRequest(`/users/${id}`, { method: 'PUT', body: JSON.stringify(changes) }, 'Could not update user'),
    deleteUser: (id) => apiRequest(`/users/${id}`, { method: 'DELETE' }, 'Could not delete user'),

    // Metrics history, SLOs, Prometheus
    getQueueMetrics: (connectionId, queueName, hours) =>
        queueRequest(connectionId, queueName, `/metrics?hours=${hours}`, {}, 'Could not load metrics'),
    getSlos: (connectionId) => apiRequest(`/${connectionId}/slos`, {}, 'Could not load SLOs'),
    createSlo: (connectionId, rule) =>
        apiRequest(`/${connectionId}/slos`, { method: 'POST', body: JSON.stringify(rule) }, 'Could not create SLO'),
    updateSlo: (connectionId, id, rule) =>
        apiRequest(`/${connectionId}/slos/${id}`, { method: 'PUT', body: JSON.stringify(rule) }, 'Could not save SLO'),
    deleteSlo: (connectionId, id) => apiRequest(`/${connectionId}/slos/${id}`, { method: 'DELETE' }, 'Could not delete SLO'),
    testSlo: (connectionId, id) => apiRequest(`/${connectionId}/slos/${id}/test`, { method: 'POST' }, 'Test notification failed'),
    getMetricsEndpoint: () => apiRequest('/metrics-endpoint', {}, 'Could not load metrics endpoint'),
    rotateMetricsToken: () => apiRequest('/metrics-endpoint/token', { method: 'POST' }, 'Could not create token'),
    disableMetricsToken: () => apiRequest('/metrics-endpoint/token', { method: 'DELETE' }, 'Could not disable endpoint'),

    // Keys for AI agents (/mcp)
    getAgentKeys: () => apiRequest('/agent-keys', {}, 'Could not load agent keys'),
    createAgentKey: (body) => apiRequest('/agent-keys', { method: 'POST', body: JSON.stringify(body) }, 'Could not create key'),
    revokeAgentKey: (id) => apiRequest(`/agent-keys/${id}`, { method: 'DELETE' }, 'Could not revoke key'),

    // Notes about failure causes
    getKnownCauses: (connectionId) => apiRequest(`/${connectionId}/known-causes`, {}, 'Could not load notes'),
    saveKnownCause: (connectionId, body) => apiRequest(`/${connectionId}/known-causes`, { method: 'POST', body: JSON.stringify(body) }, 'Could not save note'),
    deleteKnownCause: (connectionId, id) => apiRequest(`/${connectionId}/known-causes/${id}`, { method: 'DELETE' }, 'Could not delete note'),

    // Actions agents asked for, waiting for a person
    getAgentRequests: () => apiRequest('/agent-requests', {}, 'Could not load requests'),
    getAgentRequestCount: () => apiRequest('/agent-requests/count', {}, 'Could not load requests'),
    approveAgentRequest: (id) => apiRequest(`/agent-requests/${id}/approve`, { method: 'POST' }, 'Could not approve'),
    rejectAgentRequest: (id) => apiRequest(`/agent-requests/${id}/reject`, { method: 'POST' }, 'Could not reject'),

    // Queue debugging
    getQueueHealth: (connectionId, queueName) =>
        queueRequest(connectionId, queueName, '/health', {}, 'Could not load queue health'),
    setQueueLimits: (connectionId, queueName, limits) =>
        queueRequest(connectionId, queueName, '/limits', { method: 'PUT', body: JSON.stringify(limits) }, 'Could not save limits'),
    clearRateLimitWindow: (connectionId, queueName) =>
        queueRequest(connectionId, queueName, '/rate-limit-window', { method: 'DELETE' }, 'Could not clear the rate limit'),
    getSchedulers: (connectionId, queueName) =>
        queueRequest(connectionId, queueName, '/schedulers', {}, 'Could not load schedulers'),
    removeScheduler: (connectionId, queueName, key) =>
        queueRequest(connectionId, queueName, `/schedulers/${encodeURIComponent(key)}`, { method: 'DELETE' }, 'Could not remove scheduler'),
    getDedupKeys: (connectionId, queueName, refresh = false) =>
        queueRequest(connectionId, queueName, `/dedup${refresh ? '?refresh=true' : ''}`, {}, 'Could not load deduplication keys'),
    releaseDedupKey: (connectionId, queueName, dedupId) =>
        queueRequest(connectionId, queueName, `/dedup/${encodeURIComponent(dedupId)}`, { method: 'DELETE' }, 'Could not release the key'),
    getFailureTrends: (connectionId, queueName, hours = 24, buckets = 24) =>
        queueRequest(connectionId, queueName, `/failure-trends?hours=${hours}&buckets=${buckets}`, {}, 'Could not load failure trends'),
    searchPayloads: (connectionId, queueName, query) =>
        queueRequest(connectionId, queueName, '/payload-search', { method: 'POST', body: JSON.stringify(query), timeoutMs: 60000 }, 'Search failed'),

    // Auth
    register: async (username, password) => {
        const res = await fetchWithAuth(`${API_BASE}/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password }),
        });
        return res.json();
    },

    login: async (username, password) => {
        const res = await fetchWithAuth(`${API_BASE}/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password }),
        });
        return res.json();
    },

    logout: async () => {
        // Best-effort: invalidate the server-side session. Never block the
        // client logout flow, even if the request fails or the token is expired.
        try {
            await fetch(`${API_BASE}/auth/logout`, {
                method: 'POST',
                headers: getHeaders(),
            });
        } catch {
            // ignore network errors during logout
        }
    },

    // Audit logs
    getAuditLogs: async (limit = 100) => {
        const res = await fetchWithAuth(`${API_BASE}/audit-logs?limit=${limit}`, {
            headers: getHeaders(),
        });
        return res.json();
    },

    // Connections
    getConnections: async () => {
        const res = await fetchWithAuth(`${API_BASE}/connections`, {
            headers: getHeaders(),
        });
        return res.json();
    },

    createConnection: async (data) => {
        const res = await fetchWithAuth(`${API_BASE}/connections`, {
            method: 'POST',
            headers: getHeaders(),
            body: JSON.stringify(data),
        });
        const body = await res.json().catch(() => ({}));
        // Validation errors (e.g. a bad key prefix) must not read as success.
        if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
        return body;
    },

    updateConnection: async (id, data) => {
        const res = await fetchWithAuth(`${API_BASE}/connections/${id}`, {
            method: 'PUT',
            headers: getHeaders(),
            body: JSON.stringify(data),
        });
        const body = await res.json().catch(() => ({}));
        // Validation errors (e.g. a bad key prefix) must not read as success.
        if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
        return body;
    },

    deleteConnection: async (id) => {
        const res = await fetchWithAuth(`${API_BASE}/connections/${id}`, {
            method: 'DELETE',
            headers: getHeaders(),
        });
        return res.json();
    },

    testConnection: async (id) => {
        const res = await fetchWithAuth(`${API_BASE}/connections/${id}/test`, {
            method: 'POST',
            headers: getHeaders(),
            // An SSH handshake plus a Redis connect can outlast the default timeout.
            timeoutMs: 60000,
        });
        return res.json();
    },

    // Test a connection config that hasn't been saved yet. Pass `id` when
    // editing so the server can reuse stored secrets the form doesn't hold.
    testConnectionConfig: async (data) => {
        const res = await fetchWithAuth(`${API_BASE}/connections/test`, {
            method: 'POST',
            headers: getHeaders(),
            body: JSON.stringify(data),
            timeoutMs: 60000,
        });
        return res.json();
    },

    // Queues
    getQueues: async (connectionId) => {
        const res = await fetchWithAuth(`${API_BASE}/${connectionId}/queues`, {
            headers: getHeaders(),
        });
        return res.json();
    },

    // Persisted snapshot history (backlog / throughput over time).
    getHistory: async (connectionId, { queue = null, hours = 6, bucketMinutes = 5 } = {}) => {
        const params = new URLSearchParams({ hours: String(hours), bucket: String(bucketMinutes) });
        if (queue) params.set('queue', queue);
        const res = await fetchWithAuth(`${API_BASE}/${connectionId}/history?${params}`, {
            headers: getHeaders(),
        });
        return res.json();
    },

    // Locate a job by exact id across every queue (no scanning).
    findJob: async (connectionId, jobId) => {
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/job-lookup?id=${encodeURIComponent(jobId)}`,
            { headers: getHeaders() }
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Lookup failed');
        return data;
    },

    // Workers attached per queue, derived from a single CLIENT LIST call.
    getWorkers: async (connectionId) => {
        const res = await fetchWithAuth(`${API_BASE}/${connectionId}/workers`, {
            headers: getHeaders(),
        });
        return res.json();
    },

    // Duplicate-processing / out-of-order diagnostics for a queue.
    getDuplicateAnalysis: async (connectionId, queueName, sampleSize = 1000) => {
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/queues/${encodeURIComponent(queueName)}/duplicates?sample=${sampleSize}`,
            { headers: getHeaders() }
        );
        return res.json();
    },

    // Diagnostic profile for one queue: which fields the duplicate scan and
    // payload diff read. Returns { profile, source, detected, presets, presetLabels }.
    getQueueProfile: async (connectionId, queueName) => {
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/queues/${encodeURIComponent(queueName)}/profile`,
            { headers: getHeaders() }
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not load profile');
        return data;
    },

    saveQueueProfile: async (connectionId, queueName, profile) => {
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/queues/${encodeURIComponent(queueName)}/profile`,
            { method: 'PUT', headers: getHeaders(), body: JSON.stringify({ profile }) }
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not save profile');
        return data;
    },

    // Change some profile fields and leave the rest as they are on the server
    // now. The profile is edited from three places (diagnostics, job-list
    // columns, job history), so nobody saves a copy that may be stale.
    patchQueueProfile: async (connectionId, queueName, patch) => {
        const current = await api.getQueueProfile(connectionId, queueName);
        return api.saveQueueProfile(connectionId, queueName, { ...current.profile, ...patch });
    },

    // Jobs counted by one field's values, from the saved job history.
    getJobHistory: async (connectionId, queueName, { field, hours } = {}) => {
        const params = new URLSearchParams();
        if (field) params.set('field', field);
        if (hours) params.set('hours', String(hours));
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/queues/${encodeURIComponent(queueName)}/job-history?${params}`,
            { headers: getHeaders() }
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not load the job history');
        return data;
    },

    // Saved job rows for one value of a field. value === null lists jobs with no value.
    getJobHistoryJobs: async (connectionId, queueName, { field, value, hours, status } = {}) => {
        const params = new URLSearchParams({ field });
        if (value !== null && value !== undefined) params.set('value', value);
        if (hours) params.set('hours', String(hours));
        if (status) params.set('status', status);
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/queues/${encodeURIComponent(queueName)}/job-history/jobs?${params}`,
            { headers: getHeaders() }
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not load the saved jobs');
        return data.jobs;
    },

    clearJobHistory: async (connectionId, queueName) => {
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/queues/${encodeURIComponent(queueName)}/job-history`,
            { method: 'DELETE', headers: getHeaders() }
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not delete the saved history');
        return data;
    },

    // Forget the saved profile so the queue is auto-detected again.
    resetQueueProfile: async (connectionId, queueName) => {
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/queues/${encodeURIComponent(queueName)}/profile`,
            { method: 'DELETE', headers: getHeaders() }
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not reset profile');
        return data;
    },

    // Field-level diff across one entity's jobs (job ids from the dup scan).
    getPayloadDiff: async (connectionId, queueName, jobIds) => {
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/queues/${encodeURIComponent(queueName)}/payload-diff`,
            { method: 'POST', headers: getHeaders(), body: JSON.stringify({ jobIds }) }
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Payload diff failed');
        return data;
    },

    // Failed jobs grouped by normalized error message.
    getFailureGroups: async (connectionId, queueName, sampleSize = 500) => {
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/queues/${encodeURIComponent(queueName)}/failures?sample=${sampleSize}`,
            { headers: getHeaders() }
        );
        return res.json();
    },

    // Bulk retry. Pass { all: true } to retry every failed job in the queue,
    // or { ids: [...] } to retry a specific selection (max 1000).
    bulkRetryJobs: async (connectionId, queueName, payload) => {
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/queues/${encodeURIComponent(queueName)}/jobs/bulk-retry`,
            { method: 'POST', headers: getHeaders(), body: JSON.stringify(payload) }
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Bulk retry failed');
        return data;
    },

    bulkRemoveJobs: async (connectionId, queueName, ids) => {
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/queues/${encodeURIComponent(queueName)}/jobs/bulk-remove`,
            { method: 'POST', headers: getHeaders(), body: JSON.stringify({ ids }) }
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Bulk remove failed');
        return data;
    },

    // Throughput, processing time and backlog ETA for every queue.
    getThroughput: async (connectionId, windowMinutes = 15) => {
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/throughput?window=${windowMinutes}`,
            { headers: getHeaders() }
        );
        return res.json();
    },

    // Finished-per-minute over the last hour for every queue, for the small
    // line in each row of the queue board.
    getSparklines: async (connectionId, minutes = 60) => {
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/sparklines?minutes=${minutes}`,
            { headers: getHeaders() }
        );
        return res.json();
    },

    // Same, for one queue, including a per-minute series.
    getQueueThroughput: async (connectionId, queueName, windowMinutes = 30) => {
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/queues/${queueName}/throughput?window=${windowMinutes}`,
            { headers: getHeaders() }
        );
        return res.json();
    },

    // All queues + their counts in a single request. Preferred over calling
    // getQueueDetails once per queue, which does not scale past a few queues.
    getQueueStats: async (connectionId, { refresh = false } = {}) => {
        const query = refresh ? '?refresh=true' : '';
        const res = await fetchWithAuth(`${API_BASE}/${connectionId}/queue-stats${query}`, {
            headers: getHeaders(),
        });
        return res.json();
    },

    getQueueDetails: async (connectionId, queueName) => {
        const res = await fetchWithAuth(`${API_BASE}/${connectionId}/queues/${queueName}`, {
            headers: getHeaders(),
        });
        return res.json();
    },

    getJobs: async (connectionId, queueName, state = 'waiting', start = 0, end = 24, search = '') => {
        const queryParams = new URLSearchParams({
            state,
            start,
            end,
            search
        });
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/queues/${queueName}/jobs?${queryParams}`,
            { headers: getHeaders() }
        );
        return res.json();
    },

    // Aggregate jobs of a given state across ALL queues in a connection.
    getJobsByState: async (connectionId, state, limit = 100) => {
        const queryParams = new URLSearchParams({ limit });
        const res = await fetchWithAuth(
            `${API_BASE}/${connectionId}/jobs/${state}?${queryParams}`,
            { headers: getHeaders() }
        );
        return res.json();
    },

    // Convenience helpers for the two most common cross-queue views.
    getAllActiveJobs: async (connectionId, limit = 100) => {
        return api.getJobsByState(connectionId, 'active', limit);
    },

    getAllFailedJobs: async (connectionId, limit = 100) => {
        return api.getJobsByState(connectionId, 'failed', limit);
    },

    getJob: async (connectionId, queueName, jobId) => {
        return jobRequest(connectionId, queueName, jobId, '', {}, 'Could not load job');
    },

    // Job inspector: state, lock, timeline, attempts.
    inspectJob: async (connectionId, queueName, jobId) => {
        return jobRequest(connectionId, queueName, jobId, '/inspect', {}, 'Could not inspect job');
    },

    getJobLogs: async (connectionId, queueName, jobId, { start = 0, limit = 200, tail = false } = {}) => {
        const qs = new URLSearchParams({ start: String(start), limit: String(limit), tail: tail ? '1' : '0' });
        return jobRequest(connectionId, queueName, jobId, `/logs?${qs}`, {}, 'Could not load logs');
    },

    getJobFlow: async (connectionId, queueName, jobId) => {
        return jobRequest(connectionId, queueName, jobId, '/flow', {}, 'Could not load flow');
    },

    retryJob: async (connectionId, queueName, jobId) => {
        return jobRequest(connectionId, queueName, jobId, '/retry', { method: 'POST' }, 'Retry failed');
    },

    removeJob: async (connectionId, queueName, jobId, { removeChildren = true } = {}) => {
        const suffix = removeChildren ? '' : '?removeChildren=false';
        return jobRequest(connectionId, queueName, jobId, suffix, { method: 'DELETE' }, 'Remove failed');
    },

    changeJobDelay: async (connectionId, queueName, jobId, delayMs) => {
        return jobRequest(connectionId, queueName, jobId, '/delay',
            { method: 'POST', body: JSON.stringify({ delayMs }) }, 'Reschedule failed');
    },

    updateJobData: async (connectionId, queueName, jobId, data) => {
        return jobRequest(connectionId, queueName, jobId, '/data',
            { method: 'PUT', body: JSON.stringify({ data }) }, 'Saving data failed');
    },

    duplicateJob: async (connectionId, queueName, jobId) => {
        return jobRequest(connectionId, queueName, jobId, '/duplicate', { method: 'POST' }, 'Duplicate failed');
    },

    promoteJob: async (connectionId, queueName, jobId) => {
        return jobRequest(connectionId, queueName, jobId, '/promote', { method: 'POST' }, 'Promote failed');
    },

    pauseQueue: async (connectionId, queueName) => {
        const res = await fetchWithAuth(`${API_BASE}/${connectionId}/queues/${queueName}/pause`, {
            method: 'POST',
            headers: getHeaders(),
        });
        return res.json();
    },

    resumeQueue: async (connectionId, queueName) => {
        const res = await fetchWithAuth(`${API_BASE}/${connectionId}/queues/${queueName}/resume`, {
            method: 'POST',
            headers: getHeaders(),
        });
        return res.json();
    },

    // Whole-queue operations echo the queue name back as `confirmQueueName`;
    // the server refuses them without it (see server/routes/queues.js).
    cleanQueue: async (connectionId, queueName, type = 'completed', grace = 0, limit = 0) => {
        const res = await fetchWithAuth(`${API_BASE}/${connectionId}/queues/${encodeURIComponent(queueName)}/clean`, {
            method: 'POST',
            headers: getHeaders(),
            body: JSON.stringify({ type, grace, limit, confirmQueueName: queueName }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Clean failed');
        return data;
    },

    emptyQueue: async (connectionId, queueName) => {
        const res = await fetchWithAuth(`${API_BASE}/${connectionId}/queues/${encodeURIComponent(queueName)}/empty`, {
            method: 'POST',
            headers: getHeaders(),
            body: JSON.stringify({ confirmQueueName: queueName }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Empty failed');
        return data;
    },

    getRedisInfo: async (connectionId) => {
        const res = await fetchWithAuth(`${API_BASE}/${connectionId}/redis-info`, {
            headers: getHeaders(),
        });
        return res.json();
    },

    // Alerts
    getAlertSettings: async (connectionId) => {
        const res = await fetchWithAuth(`${API_BASE}/${connectionId}/alerts`, {
            headers: getHeaders(),
        });
        return res.json();
    },

    updateAlertSettings: async (connectionId, settings) => {
        const res = await fetchWithAuth(`${API_BASE}/${connectionId}/alerts`, {
            method: 'PUT',
            headers: getHeaders(),
            body: JSON.stringify(settings),
        });
        return res.json();
    },

    testWebhook: async (connectionId) => {
        const res = await fetchWithAuth(`${API_BASE}/${connectionId}/alerts/test`, {
            method: 'POST',
            headers: getHeaders(),
        });
        return res.json();
    },

    // Sessions
    getSessions: async () => {
        const res = await fetchWithAuth(`${API_BASE}/sessions`, {
            headers: getHeaders(),
        });
        return res.json();
    },

    deleteSession: async (sessionId) => {
        const res = await fetchWithAuth(`${API_BASE}/sessions/${sessionId}`, {
            method: 'DELETE',
            headers: getHeaders(),
        });
        return res.json();
    },

    deleteAllOtherSessions: async () => {
        const res = await fetchWithAuth(`${API_BASE}/sessions/all-other/sessions`, {
            method: 'DELETE',
            headers: getHeaders(),
        });
        return res.json();
    },
};
