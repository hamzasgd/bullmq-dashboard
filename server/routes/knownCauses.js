import express from 'express';
import db from '../config/database.js';
import { listNotes, saveNote, deleteNote } from '../services/KnownCauses.js';
import { logAudit } from '../utils/audit.js';

// Notes about failure causes. Mounted under /api behind auth; anyone signed in
// can read them, operators and admins can write them (server/security/policy.js).
// They live in the dashboard's own database, so a read-only connection can
// still have notes.
const router = express.Router();

const fail = (status, message) => Object.assign(new Error(message), { status });
const route = (handler) => (req, res) => {
    try {
        const connection = db.prepare('SELECT id FROM connections WHERE id = ?').get(req.params.connectionId);
        if (!connection) throw fail(404, 'Connection not found');
        res.json(handler(req, connection.id));
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
};

router.get('/:connectionId/known-causes', route((req, connectionId) => listNotes(connectionId)));

// { causeKey, queuePattern, title, explanation?, action?, link? }. Saving again
// for the same queue pattern and cause replaces the note.
router.post('/:connectionId/known-causes', route((req, connectionId) => {
    const saved = saveNote(connectionId, req.body || {}, req.user.id);
    logAudit(req.user.id, 'known_cause.save', { connectionId, noteId: saved.id, queuePattern: saved.queuePattern, action: saved.action });
    return saved;
}));

router.delete('/:connectionId/known-causes/:noteId', route((req, connectionId) => {
    const removed = deleteNote(connectionId, Number(req.params.noteId));
    logAudit(req.user.id, 'known_cause.delete', { connectionId, noteId: removed.id, queuePattern: removed.queuePattern });
    return removed;
}));

export default router;
