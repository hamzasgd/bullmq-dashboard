import db from '../config/database.js';

const insertStmt = db.prepare(
    'INSERT INTO audit_logs (user_id, action, details) VALUES (?, ?, ?)'
);

/**
 * Record a security/operationally-relevant action.
 * Never throws — auditing must not break the request it is logging.
 *
 * @param {number|null} userId   The acting user's id (or null if unauthenticated).
 * @param {string} action        Short action code, e.g. 'login', 'connection.delete'.
 * @param {object|string} [details] Extra context; objects are JSON-stringified.
 */
export function logAudit(userId, action, details) {
    try {
        const detailsStr =
            details == null
                ? null
                : typeof details === 'string'
                    ? details
                    : JSON.stringify(details);
        insertStmt.run(userId ?? null, action, detailsStr);
    } catch (error) {
        console.error('Failed to write audit log:', error.message);
    }
}

/**
 * Fetch recent audit log entries, newest first.
 */
export function getRecentAuditLogs(limit = 100) {
    return db
        .prepare(
            `SELECT a.id, a.user_id, u.username, a.action, a.details, a.created_at
             FROM audit_logs a
             LEFT JOIN users u ON u.id = a.user_id
             ORDER BY a.id DESC
             LIMIT ?`
        )
        .all(limit);
}
