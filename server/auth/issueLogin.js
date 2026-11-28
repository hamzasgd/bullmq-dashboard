import jwt from 'jsonwebtoken';
import db from '../config/database.js';
import * as sessionManager from '../sessionManager.js';
import { JWT_SECRET } from '../config/secrets.js';
import { logAudit } from '../utils/audit.js';

// Create a session and its JWT for a user who just proved who they are
// (password or SSO). Shared so both paths produce identical sessions.
export function issueLogin(user, req, method) {
    const userAgent = req.headers['user-agent'] || 'Unknown';
    const ipAddress = req.ip || req.socket?.remoteAddress || '127.0.0.1';
    const session = sessionManager.createSession(user.id, userAgent, ipAddress);
    const token = jwt.sign(
        { id: user.id, username: user.username, sessionId: session.sessionId },
        JWT_SECRET,
        { expiresIn: '24h' }
    );
    db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(Date.now(), user.id);
    logAudit(user.id, 'login.success', { sessionId: session.sessionId, ipAddress, method });
    return { token, user: publicUser(user) };
}

export function publicUser(u) {
    return {
        id: u.id,
        username: u.username,
        role: u.role,
        authProvider: u.auth_provider,
        email: u.email || null,
        displayName: u.display_name || null,
        disabled: Boolean(u.disabled),
        lastLoginAt: u.last_login_at || null,
        createdAt: u.created_at || null,
    };
}

export const passwordLoginEnabled = () => process.env.AUTH_PASSWORD_LOGIN !== 'false';
