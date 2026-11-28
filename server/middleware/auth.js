import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../config/secrets.js';
import * as sessionManager from '../sessionManager.js';
import db from '../config/database.js';
import { authorize } from '../security/policy.js';

const userStmt = db.prepare('SELECT id, username, role, disabled, auth_provider, email, display_name FROM users WHERE id = ?');
const readOnlyStmt = db.prepare('SELECT read_only FROM connections WHERE id = ?');

const isReadOnly = (connectionId) => Number(readOnlyStmt.get(connectionId)?.read_only) === 1;

// Authenticate (JWT + live session + active user) and then authorize the
// request against server/security/policy.js. The role is read from the
// database on every request, so a role change or a disabled account takes
// effect immediately, not when the token expires.
export const authMiddleware = (req, res, next) => {
    // Mounted on several routers; decide once per request.
    if (req.authz === 'allowed') return next();

    let decoded;
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return res.status(401).json({ error: 'No token provided' });
        }
        decoded = jwt.verify(authHeader.substring(7), JWT_SECRET);
    } catch {
        return res.status(401).json({ error: 'Invalid or expired token' });
    }

    // If the token carries a session, ensure that session still exists.
    // This makes session revocation effective even before the JWT expires.
    if (decoded.sessionId) {
        const session = sessionManager.getSession(decoded.sessionId);
        if (!session) {
            return res.status(401).json({ error: 'Session has been revoked or expired' });
        }
        sessionManager.updateSessionActivity(decoded.sessionId);
    }

    const user = userStmt.get(decoded.id);
    if (!user || user.disabled) {
        return res.status(401).json({ error: user ? 'This account is disabled' : 'Account no longer exists' });
    }

    req.user = {
        id: user.id,
        username: user.username,
        role: user.role,
        authProvider: user.auth_provider,
        sessionId: decoded.sessionId,
    };

    // Relative to where the dashboard is mounted (server/app.js sets it), so
    // the policy matches at / and at /ops/queues alike.
    const path = req.dashboardPath ?? (req.originalUrl || req.url).split('?')[0];
    const decision = authorize({ method: req.method, path, role: user.role, isReadOnly });
    if (!decision.allow) {
        return res.status(decision.status).json({ error: decision.error });
    }
    req.authz = 'allowed';
    next();
};

export const authenticateToken = authMiddleware;
