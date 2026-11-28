import { createHash, randomBytes } from 'node:crypto';
import db from '../config/database.js';

// Keys that let an AI agent call /mcp. A key can look ('read') or look and
// ask for actions a person approves ('propose'); it may be limited to
// some connections, may expire, and can be revoked at once. Only its SHA-256
// is stored (the key is 32 random bytes, so a plain hash is enough).

export const KEY_PREFIX = 'bma_';
const MAX_NAME = 60;
const MAX_DAYS = 3650;

const sha256 = (value) => createHash('sha256').update(String(value)).digest('hex');
const fail = (status, message) => Object.assign(new Error(message), { status });

function parseIds(text) {
    if (text === null || text === undefined) return null;
    try {
        const ids = JSON.parse(text);
        return Array.isArray(ids) ? ids.map(Number).filter(Number.isInteger) : [];
    } catch {
        // Unreadable limits mean no access, never all access.
        return [];
    }
}

const toPublic = (row, now = Date.now()) => ({
    id: row.id,
    name: row.name,
    hint: row.key_hint,
    scope: row.scope,
    connectionIds: parseIds(row.connection_ids),
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    active: !row.revoked_at && !(row.expires_at && row.expires_at <= now),
});

export function listKeys() {
    return db.prepare('SELECT * FROM agent_keys ORDER BY id DESC').all().map((r) => toPublic(r));
}

// Returns the key once, with its public record.
export const SCOPES = ['read', 'propose'];

// scope 'read': look only. scope 'propose': may also ASK for an action, which a
// person must approve in the dashboard. No scope lets an agent act by itself.
export function createKey({ name, connectionIds = null, expiresInDays = null, createdBy = null, scope = 'read' }, now = Date.now()) {
    if (!SCOPES.includes(scope)) throw fail(400, `scope must be one of: ${SCOPES.join(', ')}`);
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName || cleanName.length > MAX_NAME) throw fail(400, `name is required (at most ${MAX_NAME} characters)`);

    let ids = null;
    if (connectionIds !== null && connectionIds !== undefined) {
        if (!Array.isArray(connectionIds) || connectionIds.length === 0) {
            throw fail(400, 'connectionIds must be a non-empty array, or left out for every connection');
        }
        ids = [...new Set(connectionIds.map(Number))];
        if (ids.some((id) => !Number.isInteger(id))) throw fail(400, 'connectionIds must be connection ids');
        const known = new Set(db.prepare('SELECT id FROM connections').all().map((c) => c.id));
        const unknown = ids.filter((id) => !known.has(id));
        if (unknown.length) throw fail(400, `Unknown connection id(s): ${unknown.join(', ')}`);
    }

    let expiresAt = null;
    if (expiresInDays !== null && expiresInDays !== undefined && expiresInDays !== '') {
        const days = Number(expiresInDays);
        if (!Number.isFinite(days) || days <= 0 || days > MAX_DAYS) throw fail(400, `expiresInDays must be between 1 and ${MAX_DAYS}`);
        expiresAt = now + Math.round(days * 86400000);
    }

    const key = `${KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
    const id = db.prepare(`INSERT INTO agent_keys (name, key_sha256, key_hint, scope, connection_ids, expires_at, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(cleanName, sha256(key), key.slice(-4), scope, ids ? JSON.stringify(ids) : null, expiresAt, createdBy, now).lastInsertRowid;
    return { key, ...toPublic(db.prepare('SELECT * FROM agent_keys WHERE id = ?').get(id), now) };
}

export function revokeKey(id, now = Date.now()) {
    const row = db.prepare('SELECT * FROM agent_keys WHERE id = ?').get(id);
    if (!row) throw fail(404, 'Agent key not found');
    if (!row.revoked_at) db.prepare('UPDATE agent_keys SET revoked_at = ? WHERE id = ?').run(now, row.id);
    return toPublic(db.prepare('SELECT * FROM agent_keys WHERE id = ?').get(row.id), now);
}

// The agent behind an Authorization header, or null. Revoked and expired keys
// are refused the same way as unknown ones.
export function verifyKey(authorizationHeader, now = Date.now()) {
    const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader || '');
    if (!match || !match[1].startsWith(KEY_PREFIX)) return null;
    const row = db.prepare('SELECT * FROM agent_keys WHERE key_sha256 = ?').get(sha256(match[1]));
    if (!row || row.revoked_at || (row.expires_at && row.expires_at <= now)) return null;
    // At most one write a minute per key, so a busy agent does not churn SQLite.
    if (!row.last_used_at || now - row.last_used_at > 60000) {
        db.prepare('UPDATE agent_keys SET last_used_at = ? WHERE id = ?').run(now, row.id);
    }
    return { id: row.id, name: row.name, scope: row.scope, connectionIds: parseIds(row.connection_ids) };
}

export const mayRead = (agent, connectionId) =>
    agent.connectionIds === null || agent.connectionIds.includes(Number(connectionId));
