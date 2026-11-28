// POST /mcp: the endpoint AI agents connect to (Model Context Protocol,
// Streamable HTTP, no sessions). Authorised by an agent key (Settings > AI
// agents), not by a user login, so it sits outside /api and its policy table.
// Every tool call is checked against the key's connections and audited.
import express from 'express';
import rateLimit from 'express-rate-limit';
import { readFileSync } from 'fs';
import db from '../config/database.js';
import queueManager from '../services/QueueManager.js';
import sloService from '../services/SloService.js';
import { verifyKey, mayRead } from '../services/AgentKeys.js';
import { logAudit } from '../utils/audit.js';
import { handleMessage, ToolError, ERR } from './protocol.js';
import { createToolset, INSTRUCTIONS } from './tools.js';
import { createAgentRequests } from '../services/AgentRequests.js';
import { listNotes } from '../services/KnownCauses.js';

const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
export const SERVER_INFO = { name: 'bullmq-dashboard', version };

const rpcError = (res, status, code, message) =>
    res.status(status).json({ jsonrpc: '2.0', id: null, error: { code, message } });

// A browser page on another site must not be able to drive this endpoint (DNS
// rebinding). Requests without an Origin (every non-browser client) pass; a
// present Origin must be this host or listed in MCP_ALLOWED_ORIGINS.
export function originAllowed(origin, host, allowed = process.env.MCP_ALLOWED_ORIGINS) {
    if (!origin) return true;
    if ((allowed || '').split(',').map((s) => s.trim()).filter(Boolean).includes(origin)) return true;
    try { return new URL(origin).host === host; } catch { return false; }
}

/**
 * @param {object} [deps]  replaceable for tests
 */
// One request store per process, shared by the agent tools and the /api routes.
export const agentRequests = createAgentRequests({ db, queueManager, audit: logAudit });

export function createMcpRouter({ toolset = createToolset({ db, queueManager, sloService, mayRead, requests: agentRequests, listNotes }), audit = logAudit } = {}) {
    const router = express.Router();

    router.use(rateLimit({
        windowMs: 60 * 1000,
        max: 300,
        standardHeaders: true,
        legacyHeaders: false,
        handler: (req, res) => rpcError(res, 429, ERR.INVALID_REQUEST, 'Too many requests. Slow down.'),
    }));

    router.use((req, res, next) => {
        if (!originAllowed(req.get('origin'), req.get('host'))) return rpcError(res, 403, ERR.INVALID_REQUEST, 'Origin not allowed');
        const agent = verifyKey(req.get('authorization'));
        if (!agent) {
            res.set('WWW-Authenticate', 'Bearer');
            return rpcError(res, 401, ERR.INVALID_REQUEST, 'A valid agent key is required: Authorization: Bearer bma_...');
        }
        req.agent = agent;
        next();
    });

    router.post('/', async (req, res) => {
        const agent = req.agent;
        const callTool = async (name, args) => {
            const entry = { agent: agent.name, keyId: agent.id, tool: name };
            for (const key of ['connectionId', 'queue', 'jobId', 'action', 'requestId']) if (args[key] !== undefined) entry[key] = args[key];
            try {
                const result = await toolset.call(agent, name, args);
                audit(null, 'agent.tool', { ...entry, outcome: 'ok' });
                return result;
            } catch (err) {
                const refused = err instanceof ToolError;
                audit(null, 'agent.tool', { ...entry, outcome: refused ? 'refused' : 'error', reason: refused ? err.message : undefined });
                if (!refused) console.error(`[mcp] ${name} failed: ${err.message}`);
                throw err;
            }
        };
        try {
            const { status, body } = await handleMessage({
                message: req.body, headers: req.headers, tools: toolset.toolsFor ? toolset.toolsFor(agent) : toolset.tools, callTool,
                serverInfo: SERVER_INFO, instructions: INSTRUCTIONS,
            });
            if (body === null) return res.status(status).end();
            res.status(status).json(body);
        } catch (err) {
            console.error(`[mcp] ${err.message}`);
            rpcError(res, 500, ERR.INTERNAL, 'Internal error');
        }
    });

    // No sessions and no server-initiated stream: only POST is supported.
    router.all('/', (req, res) => res.status(405).set('Allow', 'POST').end());

    return router;
}
