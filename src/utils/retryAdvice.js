// How the server's retry advice (server/services/queue/retryAdvice.js) is
// worded on screen. Pure, so it is unit-tested.

export const RETRY_LABEL = {
    unlikely: "Retry unlikely to help",
    'may-help': 'Retry may help',
};

// Badge class for a verdict; null when there is nothing to show.
export function retryBadge(advice) {
    if (!advice || !RETRY_LABEL[advice.verdict]) return null;
    return { label: RETRY_LABEL[advice.verdict], className: advice.verdict === 'unlikely' ? 'badge badge-warning' : 'badge badge-info' };
}

// The confirm dialog before a retry: plain when the advice is absent or
// favourable, a warning that must be read when a retry is unlikely to help.
export function retryConfirm(advice, { title, message, confirmText }) {
    if (advice?.verdict !== 'unlikely') return { title, message, confirmText, type: 'info' };
    return {
        title: `${title}: unlikely to help`,
        message: `${advice.text}\n\n${message}`,
        confirmText: 'Retry anyway',
        type: 'danger',
    };
}

// For "Retry all": how many of the sampled failed jobs sit in causes where a retry is unlikely to help.
export function unlikelyShare(groups = []) {
    const flagged = groups.filter((g) => g.retry?.verdict === 'unlikely');
    return { causes: flagged.length, jobs: flagged.reduce((n, g) => n + (g.count || 0), 0) };
}
