// Session storage and management (persisted in SQLite).
import { UAParser } from 'ua-parser-js';
import crypto from 'crypto';
import db from './config/database.js';

// Map a DB row to a session object (camelCase, Date objects for timestamps).
function mapSession(row) {
    if (!row) return undefined;
    return {
        sessionId: row.session_id,
        userId: row.user_id,
        deviceType: row.device_type,
        deviceIcon: row.device_icon,
        deviceName: row.device_name,
        browser: row.browser,
        os: row.os,
        osName: row.os_name,
        ipAddress: row.ip_address,
        location: row.location,
        createdAt: new Date(row.created_at),
        lastActivity: new Date(row.last_activity)
    };
}

// Parse User-Agent to get device info
export function parseUserAgent(userAgent) {
    const parser = new UAParser(userAgent);
    const result = parser.getResult();

    // Determine device type
    let deviceType = 'desktop';
    let deviceIcon = '🖥️';

    if (result.device.type === 'mobile') {
        deviceType = 'mobile';
        deviceIcon = '📱';
    } else if (result.device.type === 'tablet') {
        deviceType = 'tablet';
        deviceIcon = '📱';
    } else if (result.os.name && result.os.name.toLowerCase().includes('mac')) {
        deviceType = 'laptop';
        deviceIcon = '💻';
    }

    // Build device name
    let deviceName = result.device.vendor || result.os.name || 'Unknown Device';
    if (result.device.model) {
        deviceName = `${result.device.vendor || ''} ${result.device.model}`.trim();
    } else if (result.os.name) {
        if (result.os.name.toLowerCase().includes('mac')) {
            deviceName = 'MacBook';
        } else if (result.os.name.toLowerCase().includes('windows')) {
            deviceName = 'Windows PC';
        } else if (result.os.name.toLowerCase().includes('linux')) {
            deviceName = 'Linux PC';
        } else {
            deviceName = result.os.name;
        }
    }

    return {
        deviceType,
        deviceIcon,
        deviceName,
        browser: `${result.browser.name || 'Unknown'} ${result.browser.version || ''}`.trim(),
        os: `${result.os.name || 'Unknown'} ${result.os.version || ''}`.trim(),
        osName: result.os.name || 'Unknown'
    };
}

// Create a new session
export function createSession(userId, userAgent, ipAddress) {
    const sessionId = crypto.randomBytes(16).toString('hex');
    const deviceInfo = parseUserAgent(userAgent);
    const now = new Date().toISOString();
    const location = ipAddress ? getLocationFromIP(ipAddress) : 'Unknown';

    db.prepare(`
        INSERT INTO sessions (
            session_id, user_id, device_type, device_icon, device_name,
            browser, os, os_name, ip_address, location, created_at, last_activity
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        sessionId,
        userId,
        deviceInfo.deviceType,
        deviceInfo.deviceIcon,
        deviceInfo.deviceName,
        deviceInfo.browser,
        deviceInfo.os,
        deviceInfo.osName,
        ipAddress,
        location,
        now,
        now
    );

    return mapSession(db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId));
}

// Get location from IP (simple mock - in production use geolocation API)
function getLocationFromIP(ip) {
    // Mock location based on IP patterns
    // In production, use ipapi.co or ip-api.com
    if (ip === '127.0.0.1' || ip === '::1' || ip.startsWith('192.168')) {
        return 'Local Network';
    }
    return 'Unknown Location';
}

// Coalesce activity writes. This runs on every authenticated request, and
// last_activity only drives the "expired after 24h" cutoff and the sessions
// list, so second-level precision buys nothing.
const ACTIVITY_WRITE_INTERVAL_MS = 60 * 1000;
const lastActivityWrite = new Map();

// Update session activity (throttled per session)
export function updateSessionActivity(sessionId, { force = false } = {}) {
    const now = Date.now();
    const writtenAt = lastActivityWrite.get(sessionId) || 0;

    if (!force && now - writtenAt < ACTIVITY_WRITE_INTERVAL_MS) return;

    db.prepare('UPDATE sessions SET last_activity = ? WHERE session_id = ?')
        .run(new Date(now).toISOString(), sessionId);
    lastActivityWrite.set(sessionId, now);
}

// Get all sessions for a user (most recent activity first)
export function getUserSessions(userId) {
    const rows = db.prepare(
        'SELECT * FROM sessions WHERE user_id = ? ORDER BY last_activity DESC'
    ).all(userId);
    return rows.map(mapSession);
}

// Delete a specific session
export function deleteSession(sessionId) {
    const result = db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
    lastActivityWrite.delete(sessionId);
    return result.changes > 0;
}

// Delete all sessions for a user except the current one
export function deleteOtherUserSessions(userId, currentSessionId) {
    const doomed = db.prepare(
        'SELECT session_id FROM sessions WHERE user_id = ? AND session_id != ?'
    ).all(userId, currentSessionId);

    const result = db.prepare(
        'DELETE FROM sessions WHERE user_id = ? AND session_id != ?'
    ).run(userId, currentSessionId);

    for (const row of doomed) lastActivityWrite.delete(row.session_id);
    return result.changes;
}

// Get session by ID
export function getSession(sessionId) {
    return mapSession(db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId));
}

// Delete sessions whose last activity is older than maxAgeMs.
// Defaults to 24h to match the JWT lifetime. Returns the number removed.
export function cleanupExpiredSessions(maxAgeMs = 24 * 60 * 60 * 1000) {
    const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
    const expired = db.prepare('SELECT session_id FROM sessions WHERE last_activity < ?').all(cutoff);
    const result = db.prepare('DELETE FROM sessions WHERE last_activity < ?').run(cutoff);

    for (const row of expired) lastActivityWrite.delete(row.session_id);
    return result.changes;
}
