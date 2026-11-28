import express from 'express';
import { agentRequests } from '../mcp/router.js';
import { RequestError } from '../services/AgentRequests.js';

// What AI agents asked for, and a person's decision on each. Mounted at
// /api/agent-requests. Anyone signed in can see the list; approving or
// rejecting needs operator, the same role that may do these actions by hand
// (see server/security/policy.js).
const router = express.Router();

const route = (handler) => async (req, res) => {
    try {
        res.json(await handler(req));
    } catch (error) {
        if (!(error instanceof RequestError)) console.error(`[agent-requests] ${error.message}`);
        res.status(error.status || 500).json({ error: error instanceof RequestError ? error.message : 'Something went wrong' });
    }
};

router.get('/', route((req) => agentRequests.list({
    status: req.query.status === 'pending' ? 'pending' : 'all',
    limit: Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200),
})));

router.get('/count', route(() => ({ pending: agentRequests.pendingCount() })));

router.post('/:id/approve', route((req) => agentRequests.approve(Number(req.params.id), req.user)));

router.post('/:id/reject', route((req) => agentRequests.reject(Number(req.params.id), req.user)));

export default router;
