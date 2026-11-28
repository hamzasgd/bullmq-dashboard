import express from 'express';
import bcrypt from 'bcryptjs';
import db from '../config/database.js';
import { publicUser } from '../auth/issueLogin.js';
import { ROLES } from '../security/policy.js';
import { logAudit } from '../utils/audit.js';

// Admin-only (see server/security/policy.js): list, create, change role,
// disable and delete accounts. There is always at least one active admin.
const router = express.Router();

const USERNAME_RE = /^[A-Za-z0-9._@+-]{2,100}$/;
const MIN_PASSWORD = 8;

const fail = (status, message) => Object.assign(new Error(message), { status });
const route = (handler) => async (req, res) => {
    try {
        res.json(await handler(req));
    } catch (error) {
        if (error.message?.includes('UNIQUE constraint')) return res.status(409).json({ error: 'That username is taken' });
        res.status(error.status || 500).json({ error: error.message });
    }
};

const activeAdmins = (exceptId = null) =>
    db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?").get(exceptId ?? -1).n;

function load(id) {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    if (!user) throw fail(404, 'User not found');
    return user;
}

router.get('/', route(() =>
    db.prepare('SELECT * FROM users ORDER BY id').all().map(publicUser)
));

// Local account with a password. SSO accounts are created on first sign-in.
router.post('/', route(async (req) => {
    const { username, password, role = 'viewer' } = req.body || {};
    if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
        throw fail(400, 'username: 2-100 characters, letters, digits and . _ @ + -');
    }
    if (typeof password !== 'string' || password.length < MIN_PASSWORD) throw fail(400, `password must be at least ${MIN_PASSWORD} characters`);
    if (!ROLES.includes(role)) throw fail(400, `role must be one of: ${ROLES.join(', ')}`);
    const hash = await bcrypt.hash(password, 10);
    const id = db.prepare("INSERT INTO users (username, password, role, auth_provider) VALUES (?, ?, ?, 'local')")
        .run(username, hash, role).lastInsertRowid;
    logAudit(req.user.id, 'user.create', { userId: Number(id), username, role });
    return publicUser(load(id));
}));

// { role?, disabled?, password? } - password only for local accounts.
router.put('/:id', route(async (req) => {
    const user = load(req.params.id);
    const { role, disabled, password } = req.body || {};
    const changes = {};

    if (role !== undefined) {
        if (!ROLES.includes(role)) throw fail(400, `role must be one of: ${ROLES.join(', ')}`);
        changes.role = role;
    }
    if (disabled !== undefined) changes.disabled = disabled ? 1 : 0;

    const losesAdmin = user.role === 'admin' && !user.disabled
        && ((changes.role && changes.role !== 'admin') || changes.disabled === 1);
    if (losesAdmin && activeAdmins(user.id) === 0) {
        throw fail(409, 'This is the last active admin; make someone else admin first');
    }
    if (user.id === req.user.id && changes.disabled === 1) throw fail(409, 'You cannot disable your own account');

    if (password !== undefined) {
        if (user.auth_provider !== 'local') throw fail(400, 'SSO accounts have no password here');
        if (typeof password !== 'string' || password.length < MIN_PASSWORD) throw fail(400, `password must be at least ${MIN_PASSWORD} characters`);
        changes.password = await bcrypt.hash(password, 10);
    }
    if (Object.keys(changes).length === 0) throw fail(400, 'Nothing to change');

    const sets = Object.keys(changes).map((k) => `${k} = @${k}`).join(', ');
    db.prepare(`UPDATE users SET ${sets} WHERE id = @id`).run({ ...changes, id: user.id });
    // A disabled account or a new password ends its sessions.
    if (changes.disabled === 1 || changes.password) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);

    logAudit(req.user.id, 'user.update', {
        userId: user.id, username: user.username,
        role: changes.role, disabled: changes.disabled, passwordReset: Boolean(changes.password),
    });
    return publicUser(load(user.id));
}));

router.delete('/:id', route((req) => {
    const user = load(req.params.id);
    if (user.id === req.user.id) throw fail(409, 'You cannot delete your own account');
    if (user.role === 'admin' && !user.disabled && activeAdmins(user.id) === 0) {
        throw fail(409, 'This is the last active admin');
    }
    db.transaction(() => {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
        // Keep the audit trail; it just no longer points at a live account.
        db.prepare('UPDATE audit_logs SET user_id = NULL WHERE user_id = ?').run(user.id);
        db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
    })();
    logAudit(req.user.id, 'user.delete', { userId: user.id, username: user.username });
    return { success: true };
}));

export default router;
