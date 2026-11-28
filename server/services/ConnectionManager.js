import Redis from 'ioredis';
import { decrypt } from '../utils/encryption.js';
import sshTunnelManager from './SshTunnelManager.js';
import { scanPrefixes } from './queue/prefixDetect.js';

// How long a successful liveness check is trusted for. Without this, every API
// call paid an extra PING round trip — noticeable on remote Redis, where a page
// making dozens of calls spent seconds just pinging.
const LIVENESS_TTL_MS = 15000;

// How long to wait for a graceful QUIT before forcing the socket shut.
const QUIT_TIMEOUT_MS = 2000;

class ConnectionManager {
    constructor() {
        this.connections = new Map();
        this.lastVerified = new Map();
    }

    async createConnection(config, connectionId = null) {
        // Resolved outside the try so an SSH failure keeps its own message
        // instead of being reported as a Redis failure.
        // With SSH enabled this returns the local end of the tunnel; the Redis
        // client dials loopback and SSH carries the traffic.
        const target = await sshTunnelManager.resolveTarget(
            connectionId ?? `adhoc:${config.host}:${config.port}`,
            config
        );

        try {
            const redisOptions = {
                host: target.host,
                port: target.port,
                db: config.database || 0,
                // Fail fast instead of hanging on unreachable hosts.
                connectTimeout: config.connect_timeout || 10000,
                retryStrategy: (times) => {
                    if (times > 3) return null;
                    return Math.min(times * 50, 2000);
                },
                // Stop reconnecting forever once the host is deemed unreachable.
                maxRetriesPerRequest: 3,
                lazyConnect: true,
            };

            // Add password if provided
            if (config.password) {
                redisOptions.password = decrypt(config.password);
            }

            // Add TLS if enabled
            if (config.tls) {
                redisOptions.tls = {};
                if (config.tls_cert) redisOptions.tls.cert = config.tls_cert;
                if (config.tls_key) redisOptions.tls.key = config.tls_key;
                if (config.tls_ca) redisOptions.tls.ca = config.tls_ca;
                // Through a tunnel the socket host is 127.0.0.1, which would
                // never match the server certificate. Verify against the real
                // hostname instead of disabling verification.
                if (target.tunnelled) redisOptions.tls.servername = config.host;
            }

            const redis = new Redis(redisOptions);

            // Attach an error handler BEFORE connecting. ioredis is an EventEmitter
            // and emits 'error' on every failed (re)connect; without a listener Node
            // logs "[ioredis] Unhandled error event" repeatedly and may crash.
            // Name the real target, and the tunnel it rides, so a failure isn't
            // reported as a plain "localhost:6379 refused".
            const label = target.tunnelled
                ? `${config.host}:${config.port} (via SSH tunnel ${target.host}:${target.port})`
                : `${config.host}:${config.port}`;

            redis.on('error', (err) => {
                console.error(`[Redis] Connection error for ${label}: ${err.code || err.message}`);
            });

            await redis.connect();

            return redis;
        } catch (error) {
            throw new Error(`Failed to connect to Redis: ${error.message}`);
        }
    }

    async getConnection(connectionId, config) {
        if (this.connections.has(connectionId)) {
            const redis = this.connections.get(connectionId);
            const verifiedAt = this.lastVerified.get(connectionId) || 0;

            // Skip the PING when ioredis reports a ready socket and we verified
            // it recently. A broken connection still surfaces as a failed
            // command on the actual request.
            if (redis.status === 'ready' && Date.now() - verifiedAt < LIVENESS_TTL_MS) {
                return redis;
            }

            try {
                await redis.ping();
                this.lastVerified.set(connectionId, Date.now());
                return redis;
            } catch (error) {
                // Connection dead, remove it
                this.connections.delete(connectionId);
                this.lastVerified.delete(connectionId);
            }
        }

        // Create new connection
        const redis = await this.createConnection(config, connectionId);
        this.connections.set(connectionId, redis);
        this.lastVerified.set(connectionId, Date.now());
        return redis;
    }

    /**
     * One-shot connectivity check. Uses a throwaway tunnel key so testing an
     * unsaved form never disturbs (or leaks into) a live connection's tunnel.
     */
    // Pings, and with { detectPrefixes: true } also reports which key prefixes
    // hold BullMQ queues (see queue/prefixDetect.js).
    async testConnection(config, { detectPrefixes = false } = {}) {
        const tunnelKey = `test:${Date.now()}:${Math.random().toString(36).slice(2)}`;
        let redis;

        try {
            redis = await this.createConnection(config, tunnelKey);
            await redis.ping();
            if (!detectPrefixes) return true;
            try {
                return await scanPrefixes(redis);
            } catch (error) {
                // SCAN can be disabled on managed Redis; the ping still passed.
                return { prefixes: [], partial: true, error: error.message };
            }
        } finally {
            if (redis) {
                // disconnect() rather than quit(): a test that failed leaves the
                // client mid-reconnect, where quit() can hang and the retries
                // keep hammering a tunnel we're about to tear down.
                try {
                    redis.disconnect(false);
                } catch (error) {
                    // already gone
                }
            }
            sshTunnelManager.closeTunnel(tunnelKey);
        }
    }

    /**
     * Shuts a client down without leaving a rejected promise behind. A bare
     * `redis.quit()` returns a promise for a QUIT command still in flight; if
     * the socket dies first (very likely when we're about to close its SSH
     * tunnel) that promise rejects with nobody listening, and an unhandled
     * rejection takes the process down.
     */
    async closeClient(redis) {
        try {
            await Promise.race([
                redis.quit(),
                // Don't wait forever on a server that never answers QUIT.
                new Promise((resolve) => setTimeout(resolve, QUIT_TIMEOUT_MS)),
            ]);
        } catch (error) {
            // Already closed or never got a reply; disconnect() below is enough.
        }

        try {
            redis.disconnect(false);
        } catch (error) {
            // already gone
        }
    }

    closeConnection(connectionId, { closeTunnel = true } = {}) {
        const redis = this.connections.get(connectionId);
        this.connections.delete(connectionId);
        this.lastVerified.delete(connectionId);

        const closed = redis ? this.closeClient(redis) : Promise.resolve();

        // Tunnels are keyed by connection id independently of the Redis client
        // cache, so tear one down even if no client was open — but only once the
        // client is gone, so its last commands don't fail against a dead tunnel.
        if (closeTunnel) {
            return closed.then(() => sshTunnelManager.closeTunnel(connectionId));
        }

        return closed;
    }

    async closeAll() {
        const clients = [...this.connections.values()];
        this.connections.clear();
        this.lastVerified.clear();

        await Promise.all(clients.map((redis) => this.closeClient(redis)));
        sshTunnelManager.closeAll();
    }
}

export default new ConnectionManager();
