import express from 'express';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import db from '../config/database.js';
import * as sessionManager from '../sessionManager.js';
import { authMiddleware } from '../middleware/auth.js';
import { issueLogin, publicUser, passwordLoginEnabled } from '../auth/issueLogin.js';
import { readConfig as readOidcConfig, startLogin, finishLogin } from '../auth/oidc.js';
import { logAudit } from '../utils/audit.js';

const router = express.Router();

// Throttle authentication attempts to slow down brute-force attacks.
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 10, // limit each IP to 10 auth attempts per window
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many attempts. Please try again later.' },
});

// Register first user (disabled after first user is created)
router.post('/register', authLimiter, async (req, res) => {
    try {
        const { username, password } = req.body;

        if (!username || !password) {
            return res.status(400).json({ error: 'Username and password are required' });
        }

        // Check if any users exist
        const userCount = db.prepare('SELECT COUNT(*) as count FROM users').get();
        if (userCount.count > 0) {
            return res.status(403).json({ error: 'Registration is disabled. Please login.' });
        }

        // Hash password
        const hashedPassword = await bcrypt.hash(password, 10);

        // Insert user
        // The first account is the admin who sets everything else up.
        const stmt = db.prepare("INSERT INTO users (username, password, role, auth_provider) VALUES (?, ?, 'admin', 'local')");
        const result = stmt.run(username, hashedPassword);

        logAudit(Number(result.lastInsertRowid), 'user.register', { username });

        res.json({
            success: true,
            message: 'User registered successfully',
            userId: result.lastInsertRowid
        });
    } catch (error) {
        if (error.message.includes('UNIQUE constraint')) {
            return res.status(400).json({ error: 'Username already exists' });
        }
        res.status(500).json({ error: error.message });
    }
});

// Login
router.post('/login', authLimiter, async (req, res) => {
    try {
        const { username, password } = req.body;

        if (!username || !password) {
            return res.status(400).json({ error: 'Username and password are required' });
        }

        if (!passwordLoginEnabled()) {
            return res.status(403).json({ error: 'Password sign-in is turned off; use single sign-on' });
        }

        const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);

        if (!user) {
            logAudit(null, 'login.failed', { username, reason: 'unknown_user' });
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        // SSO accounts have no usable password.
        if (user.auth_provider !== 'local') {
            logAudit(user.id, 'login.failed', { username, reason: 'sso_account' });
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        const valid = await bcrypt.compare(password, user.password);

        if (!valid) {
            logAudit(user.id, 'login.failed', { username, reason: 'bad_password' });
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        if (user.disabled) {
            logAudit(user.id, 'login.failed', { username, reason: 'disabled' });
            return res.status(403).json({ error: 'This account is disabled' });
        }

        const { token, user: info } = issueLogin(user, req, 'password');
        res.json({ success: true, token, user: info });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// What the login page should offer. Public.
router.get('/options', (req, res) => {
    const oidc = readOidcConfig();
    const userCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    res.json({
        passwordLogin: passwordLoginEnabled(),
        sso: oidc.enabled ? { name: oidc.providerName, url: '/api/auth/oidc/login' } : null,
        needsFirstUser: userCount === 0,
    });
});

// Single sign-on: send the browser to the identity provider...
router.get('/oidc/login', authLimiter, async (req, res) => {
    const config = readOidcConfig();
    if (!config.enabled) return res.status(404).json({ error: 'Single sign-on is not configured' });
    try {
        res.redirect(302, await startLogin(config));
    } catch (error) {
        console.error(`[oidc] start failed: ${error.message}`);
        res.redirect(302, `${req.dashboardBase || ''}/login#sso_error=${encodeURIComponent(`Could not reach the identity provider: ${error.message}`)}`);
    }
});

// ...and take it back. The token goes to the SPA in the URL fragment, which
// browsers never send to servers or put in Referer headers.
router.get('/oidc/callback', authLimiter, async (req, res) => {
    const config = readOidcConfig();
    if (!config.enabled) return res.status(404).json({ error: 'Single sign-on is not configured' });
    const q = (k) => (typeof req.query[k] === 'string' ? req.query[k] : undefined);
    try {
        const user = await finishLogin(config, {
            code: q('code'), state: q('state'), error: q('error'), errorDescription: q('error_description'),
        });
        if (user.disabled) throw Object.assign(new Error('This account is disabled'), { status: 403 });
        const { token } = issueLogin(user, req, 'oidc');
        res.redirect(302, `${req.dashboardBase || ''}/login#sso_token=${encodeURIComponent(token)}`);
    } catch (error) {
        logAudit(null, 'login.failed', { method: 'oidc', reason: error.message });
        res.redirect(302, `${req.dashboardBase || ''}/login#sso_error=${encodeURIComponent(error.message)}`);
    }
});

// The signed-in user, with their role (the UI hides what they may not do).
router.get('/me', authMiddleware, (req, res) => {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    res.json(publicUser(user));
});

// Change password (requires authentication)
router.post('/change-password', authMiddleware, async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body;

        if (!currentPassword || !newPassword) {
            return res.status(400).json({ error: 'Current and new passwords are required' });
        }
        if (typeof newPassword !== 'string' || newPassword.length < 8) {
            return res.status(400).json({ error: 'New password must be at least 8 characters' });
        }

        // Get user
        const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);

        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }
        if (user.auth_provider !== 'local') {
            return res.status(400).json({ error: 'This account signs in with single sign-on and has no password here' });
        }

        // Verify current password
        const valid = await bcrypt.compare(currentPassword, user.password);

        if (!valid) {
            return res.status(401).json({ error: 'Current password is incorrect' });
        }

        // Hash new password
        const hashedPassword = await bcrypt.hash(newPassword, 10);

        // Update password
        db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hashedPassword, req.user.id);

        logAudit(req.user.id, 'password.change', null);

        res.json({ success: true, message: 'Password changed successfully' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Logout (invalidate the current session)
router.post('/logout', authMiddleware, (req, res) => {
    try {
        if (req.user.sessionId) {
            sessionManager.deleteSession(req.user.sessionId);
        }
        logAudit(req.user.id, 'logout', { sessionId: req.user.sessionId || null });
        res.json({ success: true, message: 'Logged out successfully' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

export default router;
