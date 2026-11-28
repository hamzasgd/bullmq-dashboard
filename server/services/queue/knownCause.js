// Notes the team saved about a failure cause. Pure: validation, matching, and
// how a note changes the retry advice.
import { queueMatcher } from '../metrics/slo.js';

// What to do when this cause shows up.
export const NOTE_ACTIONS = {
    retry: 'Safe to retry',
    'no-retry': 'Do not retry',
    clean: 'Safe to delete',
    investigate: 'Needs a look',
};

const TITLE_MAX = 120;
const TEXT_MAX = 2000;
const KEY_MAX = 300;

// Returns { note } or { error }.
export function normalizeNote(input) {
    const text = (v) => (typeof v === 'string' ? v.trim() : '');
    const causeKey = text(input?.causeKey);
    if (!causeKey || causeKey.length > KEY_MAX) return { error: 'causeKey is required: the cause text as the failure list shows it' };
    const title = text(input?.title);
    if (title.length < 3 || title.length > TITLE_MAX) return { error: `title is required: 3 to ${TITLE_MAX} characters saying what this failure means` };
    const explanation = text(input?.explanation);
    if (explanation.length > TEXT_MAX) return { error: `explanation may be at most ${TEXT_MAX} characters` };
    const queuePattern = text(input?.queuePattern);
    if (!queuePattern || queuePattern.length > 300) return { error: 'queuePattern is required: a queue name, "*" for every queue, or a pattern like emails-shard-*' };
    const action = input?.action ? String(input.action) : null;
    if (action !== null && !Object.hasOwn(NOTE_ACTIONS, action)) return { error: `action must be one of: ${Object.keys(NOTE_ACTIONS).join(', ')}` };
    let link = text(input?.link) || null;
    if (link) {
        try {
            const u = new URL(link);
            if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('scheme');
            if (link.length > 500) throw new Error('length');
            link = u.toString();
        } catch {
            return { error: 'link must be an http(s) URL of at most 500 characters' };
        }
    }
    return { note: { causeKey, title, explanation: explanation || null, queuePattern, action, link } };
}

// The note for one cause in one queue. An exact queue name beats a pattern,
// a pattern beats "*"; among equals the newest edit wins.
export function findNote(notes, queueName, causeKey) {
    const rank = (pattern) => (pattern === queueName ? 3 : pattern === '*' ? 1 : 2);
    return notes
        .filter((n) => n.causeKey === causeKey && queueMatcher(n.queuePattern)(queueName))
        .sort((a, b) => rank(b.queuePattern) - rank(a.queuePattern) || b.updatedAt - a.updatedAt)[0] || null;
}

// What the team wrote beats what the dashboard guesses from the error text.
// Returns the advice to show: the note's, or the given one unchanged.
export function adviceWithNote(advice, note) {
    if (!note?.action || note.action === 'investigate') return advice ?? null;
    const says = `Your team's note says: ${NOTE_ACTIONS[note.action].toLowerCase()}. ${note.title}`;
    if (note.action === 'retry') return { verdict: 'may-help', basis: 'known-cause', text: says };
    return { verdict: 'unlikely', basis: 'known-cause', text: says };
}
