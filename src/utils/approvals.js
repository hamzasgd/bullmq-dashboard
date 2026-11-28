// Wording for the Approvals page. Pure, so it is unit-tested.

export const STATUS_LABEL = {
    pending: 'waiting',
    running: 'running',
    executed: 'done',
    failed: 'failed',
    rejected: 'rejected',
    expired: 'expired',
};

export const statusBadge = (status) => ({
    pending: 'badge badge-warning',
    running: 'badge badge-info',
    executed: 'badge badge-success',
    failed: 'badge badge-error',
    rejected: 'badge badge-primary',
    expired: 'badge badge-primary',
}[status] || 'badge badge-primary');

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// What the dashboard itself found about the jobs in a request, as sentences.
// These are facts read from Redis when the request was filed, not the agent's words.
export function previewFacts(request) {
    const p = request?.preview;
    if (!p) return [];
    const facts = [];
    if (request.action === 'retry_jobs') {
        facts.push(p.failed === p.requested
            ? `All ${plural(p.requested, 'job')} were failed when this was asked.`
            : `${p.failed} of ${plural(p.requested, 'job')} were failed when this was asked.`);
        if (p.notFailed > 0) facts.push(`${plural(p.notFailed, 'job')} ${p.notFailed === 1 ? 'was' : 'were'} not failed and cannot be retried.`);
    } else {
        facts.push(`${p.found} of ${plural(p.requested, 'job')} existed when this was asked${p.failed ? `, ${p.failed} of them failed` : ''}.`);
    }
    if (p.missing > 0) facts.push(`${plural(p.missing, 'job id')} did not exist.`);
    if (p.jobNames?.length) facts.push(`Job names: ${p.jobNames.join(', ')}.`);
    return facts;
}

// A warning that must be read before approving, or null.
export function approvalWarning(request) {
    const p = request?.preview;
    if (request?.action === 'retry_jobs' && p?.retryUnlikely > 0) {
        return p.retryUnlikely === p.failed
            ? 'A retry is unlikely to help for these jobs: they will most likely fail the same way.'
            : `A retry is unlikely to help for ${p.retryUnlikely} of these ${plural(p.failed, 'job')}: they will most likely fail the same way.`;
    }
    if (request?.action === 'remove_jobs') return 'Deleted jobs cannot be brought back.';
    if (request?.action === 'pause_queue') return 'Workers take no new jobs from a paused queue until it is resumed.';
    return null;
}

// The outcome of a decided request, as one sentence.
export function resultText(request) {
    const r = request?.result;
    if (request?.status === 'rejected') return 'Rejected. Nothing was changed.';
    if (request?.status === 'expired') return 'Nobody decided in time. Nothing was changed.';
    if (request?.status === 'failed') return `It could not run: ${r?.error || 'unknown error'}`;
    if (request?.status !== 'executed') return '';
    if (r && typeof r.succeeded === 'number') {
        const failed = r.failed?.length || 0;
        return failed ? `Done for ${r.succeeded} of ${r.requested}; ${failed} could not be changed.` : `Done for all ${plural(r.succeeded, 'job')}.`;
    }
    return 'Done.';
}
