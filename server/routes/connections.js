import express from 'express';
import db from '../config/database.js';
import { encrypt } from '../utils/encryption.js';
import connectionManager from '../services/ConnectionManager.js';
import queueManager from '../services/QueueManager.js';
import { SSH_AUTH_METHODS } from '../services/SshTunnelManager.js';
import { logAudit } from '../utils/audit.js';
import { validatePrefix } from '../services/queue/keys.js';

const router = express.Router();

// Columns safe to return to the browser. Secrets (redis password, TLS material,
// SSH password / private key / passphrase) are write-only: they go in, they
// never come back out. The has_* flags let the UI show "already stored"
// without ever shipping the value.
const PUBLIC_COLUMNS = `
    id, name, host, port, database, tls, key_prefix, read_only,
    ssh_enabled, ssh_host, ssh_port, ssh_username, ssh_auth_method,
    ssh_agent_sock, ssh_host_fingerprint,
    (password IS NOT NULL) AS has_password,
    (tls_cert IS NOT NULL) AS has_tls_cert,
    (tls_key IS NOT NULL) AS has_tls_key,
    (tls_ca IS NOT NULL) AS has_tls_ca,
    (ssh_password IS NOT NULL) AS has_ssh_password,
    (ssh_private_key IS NOT NULL) AS has_ssh_private_key,
    (ssh_passphrase IS NOT NULL) AS has_ssh_passphrase,
    created_at, updated_at
`;

const isSshEnabled = (value) => value === true || value === 1 || value === '1';

const resolveAuthMethod = (value) => {
    const method = value || 'password';
    return SSH_AUTH_METHODS.includes(method) ? method : null;
};

/**
 * Validates the SSH half of a connection payload.
 * `existing` is the current DB row on update, so an omitted secret can be
 * satisfied by the one already stored.
 */
const validateSsh = (body, existing = null) => {
    if (!isSshEnabled(body.ssh_enabled)) return null;

    if (!body.ssh_host) return 'SSH host is required when SSH tunnelling is enabled';
    if (!body.ssh_username) return 'SSH username is required when SSH tunnelling is enabled';

    const method = resolveAuthMethod(body.ssh_auth_method);
    if (!method) {
        return `SSH auth method must be one of: ${SSH_AUTH_METHODS.join(', ')}`;
    }

    if (method === 'password' && !body.ssh_password && !existing?.ssh_password) {
        return 'SSH password is required for password authentication';
    }

    if (method === 'key' && !body.ssh_private_key && !existing?.ssh_private_key) {
        return 'SSH private key is required for key authentication';
    }

    if (method === 'agent') {
        const agent = body.ssh_agent_sock || existing?.ssh_agent_sock || process.env.SSH_AUTH_SOCK;
        if (!agent) {
            return 'No SSH agent socket available. Provide an agent socket path or set SSH_AUTH_SOCK on the server';
        }
    }

    return null;
};

// Get all connections
router.get('/', (req, res) => {
    try {
        const connections = db.prepare(`SELECT ${PUBLIC_COLUMNS} FROM connections`).all();
        res.json(connections);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get single connection
router.get('/:id', (req, res) => {
    try {
        const connection = db
            .prepare(`SELECT ${PUBLIC_COLUMNS} FROM connections WHERE id = ?`)
            .get(req.params.id);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        res.json(connection);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Create new connection
router.post('/', async (req, res) => {
    try {
        const {
            name, host, port, password, database, tls, tls_cert, tls_key, tls_ca,
            ssh_enabled, ssh_host, ssh_port, ssh_username, ssh_auth_method,
            ssh_password, ssh_private_key, ssh_passphrase, ssh_agent_sock,
            ssh_host_fingerprint, key_prefix,
        } = req.body;

        if (!name || !host || !port) {
            return res.status(400).json({ error: 'Name, host, and port are required' });
        }

        const prefixError = validatePrefix(key_prefix);
        if (prefixError) {
            return res.status(400).json({ error: prefixError });
        }

        const sshError = validateSsh(req.body);
        if (sshError) {
            return res.status(400).json({ error: sshError });
        }

        const sshOn = isSshEnabled(ssh_enabled);

        const stmt = db.prepare(`
      INSERT INTO connections (
        name, host, port, password, database, tls, tls_cert, tls_key, tls_ca,
        ssh_enabled, ssh_host, ssh_port, ssh_username, ssh_auth_method,
        ssh_password, ssh_private_key, ssh_passphrase, ssh_agent_sock,
        ssh_host_fingerprint, key_prefix, read_only
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

        const result = stmt.run(
            name,
            host,
            port,
            password ? encrypt(password) : null,
            database || 0,
            tls ? 1 : 0,
            tls_cert || null,
            tls_key || null,
            tls_ca || null,
            sshOn ? 1 : 0,
            ssh_host || null,
            Number(ssh_port) || 22,
            ssh_username || null,
            resolveAuthMethod(ssh_auth_method) || 'password',
            ssh_password ? encrypt(ssh_password) : null,
            ssh_private_key ? encrypt(ssh_private_key) : null,
            ssh_passphrase ? encrypt(ssh_passphrase) : null,
            ssh_agent_sock || null,
            ssh_host_fingerprint || null,
            key_prefix || null,
            req.body.read_only ? 1 : 0
        );

        logAudit(req.user.id, 'connection.create', {
            id: Number(result.lastInsertRowid),
            name,
            host,
            port,
            ssh: sshOn ? `${ssh_username}@${ssh_host}:${Number(ssh_port) || 22}` : null,
        });

        res.json({
            success: true,
            id: result.lastInsertRowid,
            message: 'Connection created successfully'
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Update connection
router.put('/:id', async (req, res) => {
    try {
        const {
            name, host, port, password, database, tls, tls_cert, tls_key, tls_ca,
            ssh_enabled, ssh_host, ssh_port, ssh_username, ssh_auth_method,
            ssh_password, ssh_private_key, ssh_passphrase, ssh_agent_sock,
            ssh_host_fingerprint, key_prefix,
        } = req.body;
        const connectionId = req.params.id;

        const prefixError = validatePrefix(key_prefix);
        if (prefixError) {
            return res.status(400).json({ error: prefixError });
        }

        // Full row: needed so SSH validation can see secrets that are already
        // stored and therefore legitimately absent from the payload.
        const existing = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);
        if (!existing) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const sshError = validateSsh(req.body, existing);
        if (sshError) {
            return res.status(400).json({ error: sshError });
        }

        // Secrets are write-only in the UI: the edit form never receives the
        // stored password or certificates, so it can't send them back. Omitting
        // or blanking a secret therefore means "leave it alone" — writing null
        // would silently break authentication to a working Redis. Send an
        // explicit JSON null to clear one on purpose.
        const secretUpdate = (value) => {
            if (value === null) return { set: true, value: null };
            if (value === undefined || value === '') return { set: false };
            return { set: true, value };
        };

        const encryptedUpdate = (value) => secretUpdate(
            value === null ? null : (value ? encrypt(value) : value)
        );

        const secrets = {
            password: encryptedUpdate(password),
            tls_cert: secretUpdate(tls_cert),
            tls_key: secretUpdate(tls_key),
            tls_ca: secretUpdate(tls_ca),
            ssh_password: encryptedUpdate(ssh_password),
            ssh_private_key: encryptedUpdate(ssh_private_key),
            ssh_passphrase: encryptedUpdate(ssh_passphrase),
        };

        const sshOn = isSshEnabled(ssh_enabled);

        const assignments = [
            'name = ?', 'host = ?', 'port = ?', 'database = ?', 'tls = ?',
            'ssh_enabled = ?', 'ssh_host = ?', 'ssh_port = ?', 'ssh_username = ?',
            'ssh_auth_method = ?', 'ssh_agent_sock = ?', 'ssh_host_fingerprint = ?',
        ];
        const values = [
            name, host, port, database || 0, tls ? 1 : 0,
            sshOn ? 1 : 0,
            ssh_host || null,
            Number(ssh_port) || 22,
            ssh_username || null,
            resolveAuthMethod(ssh_auth_method) || 'password',
            ssh_agent_sock || null,
            ssh_host_fingerprint || null,
        ];

        // Omitted (an older client) leaves the prefix alone; '' resets it to
        // BullMQ's default. A change re-keys every queue, and the cache drop
        // below makes the next request rescan under the new prefix.
        if (key_prefix !== undefined) {
            assignments.push('key_prefix = ?');
            values.push(key_prefix || null);
        }

        // Omitted leaves it alone, like key_prefix.
        if (req.body.read_only !== undefined) {
            assignments.push('read_only = ?');
            values.push(req.body.read_only ? 1 : 0);
        }

        for (const [column, update] of Object.entries(secrets)) {
            if (update.set) {
                assignments.push(`${column} = ?`);
                values.push(update.value);
            }
        }

        assignments.push('updated_at = CURRENT_TIMESTAMP');
        values.push(connectionId);

        db.prepare(`UPDATE connections SET ${assignments.join(', ')} WHERE id = ?`).run(...values);

        // Drop every cached client for this connection — the pooled Redis
        // connection, its SSH tunnel, and the BullMQ Queues, which hold their
        // own clients bound to the old credentials and old tunnel port.
        await connectionManager.closeConnection(parseInt(connectionId));
        await queueManager.closeQueuesForConnection(parseInt(connectionId));
        // The saved queue list may belong to a different host/db/prefix now.
        db.prepare('DELETE FROM queue_list_cache WHERE connection_id = ?').run(connectionId);

        logAudit(req.user.id, 'connection.update', {
            id: Number(connectionId),
            name,
            host,
            port,
            ssh: sshOn ? `${ssh_username}@${ssh_host}:${Number(ssh_port) || 22}` : null,
            readOnly: req.body.read_only === undefined ? undefined : Boolean(req.body.read_only),
        });

        res.json({ success: true, message: 'Connection updated successfully' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Delete connection
router.delete('/:id', async (req, res) => {
    try {
        const connectionId = req.params.id;

        // Close connection (and its SSH tunnel) if active
        await connectionManager.closeConnection(parseInt(connectionId));
        await queueManager.closeQueuesForConnection(parseInt(connectionId));

        const stmt = db.prepare('DELETE FROM connections WHERE id = ?');
        const result = stmt.run(connectionId);

        if (result.changes === 0) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        logAudit(req.user.id, 'connection.delete', { id: Number(connectionId) });

        res.json({ success: true, message: 'Connection deleted successfully' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Test connection
router.post('/:id/test', async (req, res) => {
    try {
        const connectionId = req.params.id;
        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        if (!connection) {
            return res.status(404).json({ error: 'Connection not found' });
        }

        const detected = await connectionManager.testConnection(connection, { detectPrefixes: true });
        res.json({ success: true, message: 'Connection successful', ...detected });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Test new connection (without saving)
router.post('/test', async (req, res) => {
    try {
        const {
            host, port, password, database, tls, tls_cert, tls_key, tls_ca,
            ssh_enabled, ssh_host, ssh_port, ssh_username, ssh_auth_method,
            ssh_password, ssh_private_key, ssh_passphrase, ssh_agent_sock,
            ssh_host_fingerprint, id,
        } = req.body;

        if (!host || !port) {
            return res.status(400).json({ error: 'Host and port are required' });
        }

        // When editing an existing connection the form holds no secrets, so fall
        // back to the stored ones for any the client didn't supply.
        const stored = id ? db.prepare('SELECT * FROM connections WHERE id = ?').get(id) : null;

        const sshError = validateSsh(req.body, stored);
        if (sshError) {
            return res.status(400).json({ error: sshError });
        }

        // Secrets are stored encrypted, so encrypt the plaintext ones from the
        // form to give testConnection a uniformly shaped config.
        const secret = (plain, storedValue) => {
            if (plain) return encrypt(plain);
            return storedValue || null;
        };

        const config = {
            host,
            port,
            password: secret(password, stored?.password),
            database: database || 0,
            tls: tls ? 1 : 0,
            tls_cert: tls_cert || stored?.tls_cert || null,
            tls_key: tls_key || stored?.tls_key || null,
            tls_ca: tls_ca || stored?.tls_ca || null,
            ssh_enabled: isSshEnabled(ssh_enabled) ? 1 : 0,
            ssh_host: ssh_host || null,
            ssh_port: Number(ssh_port) || 22,
            ssh_username: ssh_username || null,
            ssh_auth_method: resolveAuthMethod(ssh_auth_method) || 'password',
            ssh_password: secret(ssh_password, stored?.ssh_password),
            ssh_private_key: secret(ssh_private_key, stored?.ssh_private_key),
            ssh_passphrase: secret(ssh_passphrase, stored?.ssh_passphrase),
            ssh_agent_sock: ssh_agent_sock || stored?.ssh_agent_sock || null,
            ssh_host_fingerprint: ssh_host_fingerprint || stored?.ssh_host_fingerprint || null,
        };

        const detected = await connectionManager.testConnection(config, { detectPrefixes: true });
        res.json({ success: true, message: 'Connection successful', ...detected });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

export default router;
