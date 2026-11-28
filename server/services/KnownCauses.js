import db from '../config/database.js';
import { normalizeNote, findNote, adviceWithNote, NOTE_ACTIONS } from './queue/knownCause.js';
import { normalizeFailureReason } from './queue/failureReason.js';

// Saved notes about failure causes, per connection. See queue/knownCause.js
// for the rules; this file is the SQLite side.

const fail = (status, message) => Object.assign(new Error(message), { status });

const toPublic = (r) => ({
    id: r.id,
    connectionId: r.connection_id,
    queuePattern: r.queue_pattern,
    causeKey: r.cause_key,
    title: r.title,
    explanation: r.explanation,
    action: r.action,
    actionLabel: r.action ? NOTE_ACTIONS[r.action] : null,
    link: r.link,
    createdBy: r.created_by_name ?? null,
    createdAt: r.created_at,
    updatedBy: r.updated_by_name ?? null,
    updatedAt: r.updated_at,
});
const SELECT = `SELECT k.*, c.username AS created_by_name, u.username AS updated_by_name
    FROM known_causes k LEFT JOIN users c ON c.id = k.created_by LEFT JOIN users u ON u.id = k.updated_by`;

export function listNotes(connectionId) {
    return db.prepare(`${SELECT} WHERE k.connection_id = ? ORDER BY k.updated_at DESC`).all(connectionId).map(toPublic);
}

// Create, or replace the note already saved for the same queue pattern and cause.
export function saveNote(connectionId, input, userId, now = Date.now()) {
    const { note, error } = normalizeNote(input);
    if (error) throw fail(400, error);
    db.prepare(`INSERT INTO known_causes (connection_id, queue_pattern, cause_key, title, explanation, action, link, created_by, created_at, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (connection_id, queue_pattern, cause_key) DO UPDATE SET
            title = excluded.title, explanation = excluded.explanation, action = excluded.action, link = excluded.link,
            updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
        .run(connectionId, note.queuePattern, note.causeKey, note.title, note.explanation, note.action, note.link, userId, now, userId, now);
    const row = db.prepare(`${SELECT} WHERE k.connection_id = ? AND k.queue_pattern = ? AND k.cause_key = ?`).get(connectionId, note.queuePattern, note.causeKey);
    return toPublic(row);
}

export function deleteNote(connectionId, id) {
    const row = db.prepare(`${SELECT} WHERE k.id = ? AND k.connection_id = ?`).get(id, connectionId);
    if (!row) throw fail(404, 'Note not found');
    db.prepare('DELETE FROM known_causes WHERE id = ?').run(row.id);
    return toPublic(row);
}

// Adds `known` (the matching note, or null) to each failure group and lets a
// note's verdict replace the guessed retry advice.
export function annotateGroups(connectionId, queueName, groups) {
    const notes = listNotes(connectionId);
    if (notes.length === 0) return groups.map((g) => ({ ...g, known: null }));
    return groups.map((g) => {
        const known = findNote(notes, queueName, g.key);
        return { ...g, known, retry: adviceWithNote(g.retry, known) };
    });
}

// The note for one failed job's error, or null.
export function noteForReason(connectionId, queueName, reason) {
    if (!reason) return null;
    const notes = listNotes(connectionId);
    return notes.length ? findNote(notes, queueName, normalizeFailureReason(reason)) : null;
}

export { adviceWithNote };
