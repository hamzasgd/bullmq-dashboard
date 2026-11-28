import express from 'express';
import { listKeys, createKey, revokeKey } from '../services/AgentKeys.js';
import { logAudit } from '../utils/audit.js';

// Admin-only (see server/security/policy.js): keys that let AI agents read
// queues through /mcp. Mounted at /api/agent-keys.
const router = express.Router();

const route = (handler) => (req, res) => {
    try {
        res.json(handler(req));
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
};

router.get('/', route(() => listKeys()));

// { name, connectionIds?: number[], expiresInDays?: number }. The key itself is
// only ever returned here.
router.post('/', route((req) => {
    const { name, connectionIds, expiresInDays, scope } = req.body || {};
    const created = createKey({ name, connectionIds, expiresInDays, scope, createdBy: req.user.id });
    logAudit(req.user.id, 'agent_key.create', {
        keyId: created.id, name: created.name, scope: created.scope, connectionIds: created.connectionIds, expiresAt: created.expiresAt,
    });
    return created;
}));

router.delete('/:id', route((req) => {
    const revoked = revokeKey(req.params.id);
    logAudit(req.user.id, 'agent_key.revoke', { keyId: revoked.id, name: revoked.name });
    return revoked;
}));

export default router;
