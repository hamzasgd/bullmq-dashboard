// Wording for saved notes about failure causes. Pure, so it is unit-tested.
// The options mirror NOTE_ACTIONS in server/services/queue/knownCause.js.

export const NOTE_ACTION_OPTIONS = [
    ['', 'No advice'],
    ['retry', 'Safe to retry'],
    ['no-retry', 'Do not retry'],
    ['clean', 'Safe to delete'],
    ['investigate', 'Needs a look'],
];

export const noteBadgeClass = (action) => ({
    retry: 'badge badge-success',
    'no-retry': 'badge badge-warning',
    clean: 'badge badge-info',
    investigate: 'badge badge-warning',
}[action] || 'badge badge-primary');

// Which queues a note applies to, in words.
export function noteScope(queuePattern, queueName) {
    if (queuePattern === '*') return 'every queue in this connection';
    if (queuePattern === queueName) return 'this queue';
    return `queues matching ${queuePattern}`;
}

// A blank form for a cause, or the saved note ready to edit.
export function noteForm(group, queueName) {
    const n = group?.known;
    return {
        causeKey: group?.key ?? '',
        title: n?.title ?? '',
        explanation: n?.explanation ?? '',
        action: n?.action ?? '',
        link: n?.link ?? '',
        queuePattern: n?.queuePattern ?? queueName,
    };
}

// Same rule as queueMatcher on the server: a name, "*", or a pattern where "*"
// matches any characters.
export function patternMatches(pattern, queueName) {
    if (pattern === '*') return true;
    if (!pattern.includes('*')) return pattern === queueName;
    const re = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    return re.test(queueName);
}

// Notes that apply to this queue but match none of the causes on screen: the
// error they describe is not happening right now. Kept visible so they can be
// read or tidied up.
export function notesNotSeen(notes = [], groups = [], queueName = '') {
    const seen = new Set(groups.map((g) => g.known?.id).filter(Boolean));
    return notes.filter((n) => !seen.has(n.id) && patternMatches(n.queuePattern, queueName));
}
