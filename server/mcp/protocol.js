// The MCP side of /mcp: one JSON-RPC message in, one HTTP answer out. Pure: no
// Express, no database, so it is unit-tested directly.
//
// Speaks protocol 2026-07-28 (stateless: every request carries its version in
// params._meta, mirrored in HTTP headers) and, for older clients, the
// `initialize` handshake of 2025-03-26 .. 2025-11-25. No sessions either way.

export const MODERN_VERSION = '2026-07-28';
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_SERVER = 'io.modelcontextprotocol/serverInfo';

export const ERR = {
    PARSE: -32700,
    INVALID_REQUEST: -32600,
    METHOD_NOT_FOUND: -32601,
    INVALID_PARAMS: -32602,
    INTERNAL: -32603,
    HEADER_MISMATCH: -32020,
    UNSUPPORTED_VERSION: -32022,
};

// An error a tool wants the agent to read (bad argument, not found, not
// allowed). Anything else thrown by a tool is reported without its message.
export class ToolError extends Error {}

const TTL_MS = 5 * 60 * 1000;

const error = (status, id, code, message, data) => ({
    status,
    body: { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } },
});

// Mcp-Name may arrive as "=?base64?...?=" when it is not plain ASCII.
export function decodeHeaderValue(value) {
    const m = /^=\?base64\?(.*)\?=$/.exec(value ?? '');
    if (!m) return value;
    try { return Buffer.from(m[1], 'base64').toString('utf8'); } catch { return value; }
}

/**
 * @param {object} input
 * @param {unknown} input.message   parsed JSON body
 * @param {object} input.headers    lower-cased HTTP headers
 * @param {Array}  input.tools      tool definitions for tools/list
 * @param {(name: string, args: object) => Promise<object>} input.callTool
 * @param {{name: string, version: string}} input.serverInfo
 * @param {string} [input.instructions]
 * @returns {Promise<{status: number, body: object|null}>}
 */
export async function handleMessage({ message, headers = {}, tools, callTool, serverInfo, instructions }) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
        return error(400, null, ERR.INVALID_REQUEST, 'The body must be one JSON-RPC message');
    }
    const { id, method, params } = message;
    if (message.jsonrpc !== '2.0' || typeof method !== 'string') {
        return error(400, id, ERR.INVALID_REQUEST, 'Not a JSON-RPC 2.0 request');
    }
    // Notifications (no id) need no answer. Older clients send notifications/initialized.
    if (id === undefined || id === null) return { status: 202, body: null };
    if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
        return error(400, id, ERR.INVALID_PARAMS, 'params must be an object');
    }

    const bodyVersion = params?._meta?.[META_VERSION];
    const modern = bodyVersion !== undefined;

    if (modern) {
        const headerVersion = headers['mcp-protocol-version'];
        if (headerVersion !== bodyVersion) {
            return error(400, id, ERR.HEADER_MISMATCH,
                `Header mismatch: MCP-Protocol-Version header '${headerVersion ?? ''}' does not match body value '${bodyVersion}'`);
        }
        if (bodyVersion !== MODERN_VERSION) {
            return error(400, id, ERR.UNSUPPORTED_VERSION, `Unsupported protocol version '${bodyVersion}'`,
                { supported: [MODERN_VERSION], requested: bodyVersion });
        }
        if (headers['mcp-method'] !== method) {
            return error(400, id, ERR.HEADER_MISMATCH,
                `Header mismatch: Mcp-Method header '${headers['mcp-method'] ?? ''}' does not match body value '${method}'`);
        }
        if (method === 'tools/call' && decodeHeaderValue(headers['mcp-name']) !== params?.name) {
            return error(400, id, ERR.HEADER_MISMATCH,
                `Header mismatch: Mcp-Name header does not match body value '${params?.name ?? ''}'`);
        }
    }

    const ok = (result) => ({
        status: 200,
        body: {
            jsonrpc: '2.0',
            id,
            result: modern
                ? { resultType: 'complete', ...result, _meta: { ...(result._meta || {}), [META_SERVER]: serverInfo } }
                : result,
        },
    });
    const capabilities = { tools: {} };

    switch (method) {
        case 'server/discover':
            return ok({
                supportedVersions: [MODERN_VERSION],
                capabilities,
                ...(instructions ? { instructions } : {}),
                ttlMs: TTL_MS,
                cacheScope: 'private',
            });

        // Older clients only.
        case 'initialize': {
            const asked = params?.protocolVersion;
            return ok({
                protocolVersion: LEGACY_VERSIONS.includes(asked) ? asked : LEGACY_VERSIONS[0],
                capabilities,
                serverInfo,
                ...(instructions ? { instructions } : {}),
            });
        }
        case 'ping':
            return ok({});

        case 'tools/list':
            return ok({ tools, ttlMs: TTL_MS, cacheScope: 'private' });

        case 'tools/call': {
            const name = params?.name;
            const tool = tools.find((t) => t.name === name);
            if (!tool) return error(modern ? 400 : 200, id, ERR.INVALID_PARAMS, `Unknown tool: ${name}`);
            const args = params.arguments ?? {};
            if (typeof args !== 'object' || args === null || Array.isArray(args)) {
                return error(modern ? 400 : 200, id, ERR.INVALID_PARAMS, 'arguments must be an object');
            }
            try {
                const result = await callTool(name, args);
                return ok({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: false });
            } catch (err) {
                // Tool failures are results the model can read and react to,
                // not protocol errors. Unexpected errors keep their message
                // private: it may hold a host name or a key.
                const text = err instanceof ToolError ? err.message : 'The tool failed. The dashboard log has the details.';
                return ok({ content: [{ type: 'text', text }], isError: true });
            }
        }

        default:
            return error(modern ? 404 : 200, id, ERR.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
}
