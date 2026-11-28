import net from 'net';
import crypto from 'crypto';
import { Client } from 'ssh2';
import { decrypt } from '../utils/encryption.js';

// Tunnels always bind to loopback only. Binding 0.0.0.0 would expose the
// remote Redis to anyone who can reach this dashboard host.
const LOCAL_HOST = '127.0.0.1';
const READY_TIMEOUT_MS = 20000;
const KEEPALIVE_INTERVAL_MS = 10000;
// How long to wait for the SSH server to answer a direct-tcpip channel request.
const FORWARD_OPEN_TIMEOUT_MS = 8000;

export const SSH_AUTH_METHODS = ['password', 'key', 'agent'];

/**
 * Normalises the various fingerprint spellings people paste in:
 *   SHA256:abc...            (ssh-keygen -lf)
 *   abc...=                  (bare base64, with or without padding)
 *   MD5:aa:bb:cc / aa:bb:cc  (legacy hex colon form)
 */
const normalizeFingerprint = (value) => {
    const trimmed = String(value).trim();
    const withoutPrefix = trimmed.replace(/^(SHA256|MD5):/i, '');
    if (/^[0-9a-f]{2}(:[0-9a-f]{2})+$/i.test(withoutPrefix)) {
        return { type: 'md5', value: withoutPrefix.toLowerCase() };
    }
    return { type: 'sha256', value: withoutPrefix.replace(/=+$/, '') };
};

const hostKeyFingerprints = (keyBuffer) => ({
    sha256: crypto.createHash('sha256').update(keyBuffer).digest('base64').replace(/=+$/, ''),
    md5: crypto.createHash('md5').update(keyBuffer).digest('hex').match(/.{2}/g).join(':'),
});

/**
 * Builds ssh2 connect options from a stored connection row. Secrets on the row
 * are AES-encrypted; they are decrypted here and never leave this module.
 */
const buildSshOptions = (config) => {
    if (!config.ssh_host) throw new Error('SSH host is required when SSH tunnelling is enabled');
    if (!config.ssh_username) throw new Error('SSH username is required when SSH tunnelling is enabled');

    const method = config.ssh_auth_method || 'password';
    if (!SSH_AUTH_METHODS.includes(method)) {
        throw new Error(`Unsupported SSH auth method: ${method}`);
    }

    const options = {
        host: config.ssh_host,
        port: Number(config.ssh_port) || 22,
        username: config.ssh_username,
        readyTimeout: READY_TIMEOUT_MS,
        keepaliveInterval: KEEPALIVE_INTERVAL_MS,
    };

    if (method === 'key') {
        if (!config.ssh_private_key) throw new Error('SSH private key is required for key authentication');
        options.privateKey = decrypt(config.ssh_private_key);
        if (config.ssh_passphrase) options.passphrase = decrypt(config.ssh_passphrase);
    } else if (method === 'agent') {
        const agent = config.ssh_agent_sock || process.env.SSH_AUTH_SOCK;
        if (!agent) {
            throw new Error('No SSH agent socket available (set SSH_AUTH_SOCK or provide an agent socket path)');
        }
        options.agent = agent;
    } else {
        if (!config.ssh_password) throw new Error('SSH password is required for password authentication');
        options.password = decrypt(config.ssh_password);
        // Some servers only offer keyboard-interactive; answer its prompts with
        // the same password so those hosts work too.
        options.tryKeyboard = true;
    }

    if (config.ssh_host_fingerprint) {
        const expected = normalizeFingerprint(config.ssh_host_fingerprint);
        options.hostVerifier = (keyBuffer) => {
            const actual = hostKeyFingerprints(keyBuffer);
            return actual[expected.type] === expected.value;
        };
    }

    return options;
};

class SshTunnelManager {
    constructor() {
        // key -> { client, server, host, port }
        this.tunnels = new Map();
        // key -> Promise, so concurrent callers share one tunnel setup
        this.pending = new Map();
    }

    static isEnabled(config) {
        return Boolean(config && (config.ssh_enabled === 1 || config.ssh_enabled === true));
    }

    key(connectionId) {
        return String(connectionId);
    }

    /**
     * Resolves the address a Redis client should actually dial. Without SSH this
     * is the configured host/port; with SSH it's the local end of the tunnel.
     * `tunnelled` tells callers they need `tls.servername` to keep certificate
     * validation working against the real hostname.
     */
    async resolveTarget(connectionId, config) {
        if (!SshTunnelManager.isEnabled(config)) {
            return { host: config.host, port: Number(config.port), tunnelled: false };
        }

        const tunnel = await this.getTunnel(connectionId, config);
        return { host: tunnel.host, port: tunnel.port, tunnelled: true };
    }

    async getTunnel(connectionId, config) {
        const key = this.key(connectionId);
        const existing = this.tunnels.get(key);

        if (existing) {
            if (existing.server.listening) return existing;
            this.destroy(key);
        }

        const inflight = this.pending.get(key);
        if (inflight) return inflight;

        const promise = this.createTunnel(key, config)
            .then((tunnel) => {
                this.tunnels.set(key, tunnel);
                this.pending.delete(key);
                return tunnel;
            })
            .catch((error) => {
                this.pending.delete(key);
                throw error;
            });

        this.pending.set(key, promise);
        return promise;
    }

    async createTunnel(key, config) {
        const sshOptions = buildSshOptions(config);
        const client = new Client();
        const label = `${sshOptions.username}@${sshOptions.host}:${sshOptions.port}`;
        let ready = false;
        let failHandshake = null;

        // One permanent 'error' listener for the client's whole lifetime.
        // ssh2 re-emits socket errors on the Client, including ones that arrive
        // after we've ended it (a late `read ECONNRESET` is common). A one-shot
        // listener gets consumed by the first failure, and the next error then
        // has no listener at all — which crashes the process.
        client.on('error', (err) => {
            if (!ready) {
                if (failHandshake) failHandshake(err);
                return;
            }
            console.error(`[SSH] Tunnel ${key} (${label}) error: ${err.code || err.message}`);
        });

        client.on('close', () => {
            // Handshake failures report through the rejected promise; only a
            // drop on an established tunnel needs client cleanup.
            if (!ready) return;
            console.warn(`[SSH] Tunnel ${key} (${label}) closed`);
            this.handleTunnelLost(key);
        });

        await new Promise((resolve, reject) => {
            failHandshake = (err) => {
                failHandshake = null;
                client.end();
                reject(new Error(`SSH connection to ${sshOptions.host}:${sshOptions.port} failed: ${err.message}`));
            };

            client.once('ready', () => {
                ready = true;
                failHandshake = null;
                resolve();
            });

            if (sshOptions.tryKeyboard) {
                client.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
                    finish(prompts.map(() => sshOptions.password));
                });
            }

            try {
                client.connect(sshOptions);
            } catch (err) {
                // e.g. an unparseable private key throws synchronously here.
                failHandshake(err);
            }
        });

        const target = `${config.host}:${config.port}`;

        const server = net.createServer((socket) => {
            socket.on('error', (err) => {
                console.error(`[SSH] Local socket error on tunnel ${key}: ${err.code || err.message}`);
            });

            // A server that never answers the channel request would otherwise
            // leave the caller hanging until its own connect timeout, with
            // nothing in the log to explain it.
            let openTimer = setTimeout(() => {
                openTimer = null;
                console.error(
                    `[SSH] Tunnel ${key}: no response opening a channel to ${target} within ${FORWARD_OPEN_TIMEOUT_MS}ms. ` +
                    `Check that Redis is reachable at ${target} from ${label} and that sshd allows TCP forwarding (AllowTcpForwarding yes).`
                );
                socket.destroy();
            }, FORWARD_OPEN_TIMEOUT_MS);

            client.forwardOut(
                LOCAL_HOST,
                socket.remotePort || 0,
                config.host,
                Number(config.port),
                (err, stream) => {
                    if (openTimer === null) {
                        // Already timed out and gave up; drop the late channel.
                        if (stream) stream.destroy();
                        return;
                    }
                    clearTimeout(openTimer);

                    if (err) {
                        console.error(
                            `[SSH] Tunnel ${key}: forward to ${target} refused by ${label}: ${err.message}. ` +
                            `Redis must be reachable at ${target} from the SSH host.`
                        );
                        socket.destroy();
                        return;
                    }

                    stream.on('error', (streamErr) => {
                        console.error(`[SSH] Stream error on tunnel ${key}: ${streamErr.message}`);
                        socket.destroy();
                    });

                    socket.pipe(stream).pipe(socket);
                }
            );
        });

        server.on('error', (err) => {
            console.error(`[SSH] Local listener error on tunnel ${key}: ${err.message}`);
        });

        const port = await new Promise((resolve, reject) => {
            server.once('error', reject);
            // Port 0 = let the OS pick a free ephemeral port.
            server.listen(0, LOCAL_HOST, () => resolve(server.address().port));
        });

        console.log(`[SSH] Tunnel ${key} ready: ${LOCAL_HOST}:${port} -> ${target} via ${label}`);

        return { client, server, host: LOCAL_HOST, port };
    }

    /**
     * The SSH link dropped, so every Redis client pointed at the dead local port
     * is now useless. Drop them so the next request rebuilds tunnel and clients.
     * Imported lazily to avoid an import cycle with ConnectionManager.
     */
    async handleTunnelLost(key) {
        if (!this.tunnels.has(key)) return;
        this.destroy(key);

        try {
            const [{ default: connectionManager }, { default: queueManager }] = await Promise.all([
                import('./ConnectionManager.js'),
                import('./QueueManager.js'),
            ]);
            // Callers key the client cache by number or string depending on the
            // route; clear both spellings.
            await Promise.all([
                connectionManager.closeConnection(Number(key), { closeTunnel: false }),
                connectionManager.closeConnection(key, { closeTunnel: false }),
                queueManager.closeQueuesForConnection(key),
            ]);
        } catch (error) {
            console.error(`[SSH] Failed to clean up clients for tunnel ${key}: ${error.message}`);
        }
    }

    destroy(key) {
        const tunnel = this.tunnels.get(key);
        if (!tunnel) return;

        this.tunnels.delete(key);
        try {
            tunnel.server.close();
        } catch (error) {
            // already closed
        }
        try {
            tunnel.client.end();
        } catch (error) {
            // already closed
        }
    }

    closeTunnel(connectionId) {
        this.destroy(this.key(connectionId));
    }

    closeAll() {
        for (const key of [...this.tunnels.keys()]) {
            this.destroy(key);
        }
        this.pending.clear();
    }
}

export default new SshTunnelManager();
