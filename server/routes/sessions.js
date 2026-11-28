import express from 'express';
import { authenticateToken } from '../middleware/auth.js';
import * as sessionManager from '../sessionManager.js';

const router = express.Router();

// Get all sessions for the current user
router.get('/', authenticateToken, async (req, res) => {
    try {
        const sessions = sessionManager.getUserSessions(req.user.id);

        // Mark which session is the current one
        const sessionsWithCurrent = sessions.map(session => ({
            ...session,
            isCurrent: session.sessionId === req.user.sessionId,
            // Format dates for frontend
            createdAt: session.createdAt.toISOString(),
            lastActivity: session.lastActivity.toISOString(),
            lastActivityRelative: getRelativeTime(session.lastActivity)
        }));

        res.json({ sessions: sessionsWithCurrent });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Delete a specific session
router.delete('/:sessionId', authenticateToken, async (req, res) => {
    try {
        const { sessionId } = req.params;

        // Prevent deleting current session
        if (sessionId === req.user.sessionId) {
            return res.status(400).json({ error: 'Cannot delete current session' });
        }

        // Verify the session belongs to this user
        const session = sessionManager.getSession(sessionId);
        if (!session) {
            return res.status(404).json({ error: 'Session not found' });
        }

        if (session.userId !== req.user.id) {
            return res.status(403).json({ error: 'Unauthorized' });
        }

        sessionManager.deleteSession(sessionId);
        res.json({ success: true, message: 'Session deleted' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Delete all other sessions (keep current)
router.delete('/all-other/sessions', authenticateToken, async (req, res) => {
    try {
        const deletedCount = sessionManager.deleteOtherUserSessions(
            req.user.id,
            req.user.sessionId
        );

        res.json({
            success: true,
            message: `Logged out ${deletedCount} other session(s)`,
            deletedCount
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Helper function to get relative time
function getRelativeTime(date) {
    const now = new Date();
    const diff = now - date;
    const seconds = Math.floor(diff / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (seconds < 60) return 'Just now';
    if (minutes < 60) return `${minutes} minute${minutes > 1 ? 's' : ''} ago`;
    if (hours < 24) return `${hours} hour${hours > 1 ? 's' : ''} ago`;
    return `${days} day${days > 1 ? 's' : ''} ago`;
}

export default router;
