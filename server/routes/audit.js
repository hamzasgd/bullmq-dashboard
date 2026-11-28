import express from 'express';
import { getRecentAuditLogs } from '../utils/audit.js';

const router = express.Router();

// Get recent audit log entries (newest first).
router.get('/', (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
        const logs = getRecentAuditLogs(limit);
        res.json(logs);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

export default router;
