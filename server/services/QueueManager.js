import { Queue } from 'bullmq';
import sshTunnelManager from './SshTunnelManager.js';
import { discoveryMethods } from './queue/discovery.js';
import { jobMethods } from './queue/jobs.js';
import { throughputMethods } from './queue/throughput.js';
import { diagnosticMethods } from './queue/diagnostics.js';
import { failureMethods } from './queue/failures.js';
import { actionMethods } from './queue/actions.js';
import { redisInfoMethods } from './queue/redisInfo.js';
import { inspectorMethods } from './queue/inspector.js';
import { debugToolMethods } from './queue/debugTools.js';
import { resolvePrefix } from './queue/keys.js';
import { guardWrites } from '../security/readOnlyGuard.js';

// One QueueManager per process. It owns the shared state — cached BullMQ Queue
// instances (each holding its own Redis client) and the queue-list cache — and
// their lifecycle. The features live in ./queue/ and are mixed onto the
// prototype below, so callers keep using `queueManager.<method>(...)` and every
// feature method shares `this` with the cache and getQueue().
//
//   queue/keys.js, stats.js, payload.js,     pure helpers, no I/O (unit-tested
//   failureReason.js, webhookAnalysis.js,    in server/test/pure.test.js)
//   redisInfoParse.js, luaScripts.js,
//   profiles.js, prefixDetect.js
//   queue/discovery.js                       queue list + counts
//   queue/jobs.js                            reading jobs, search, id lookup
//   queue/throughput.js                      rates, durations, ETA
//   queue/diagnostics.js                     duplicates, payload diff (per-queue profiles)
//   queue/failures.js                        failure triage, bulk retry/remove
//   queue/actions.js                         single-job and queue operations
//   queue/redisInfo.js                       workers (CLIENT LIST), INFO
class QueueManager {
    constructor() {
        this.queues = new Map();
        this.queueEvents = new Map();
        this.queueListCache = new Map();
        this.queueListInflight = new Map();
    }

    async getQueue(connectionId, queueName, config) {
        const queueKey = `${connectionId}:${queueName}`;

        if (this.queues.has(queueKey)) {
            return this.queues.get(queueKey);
        }

        // BullMQ builds its own Redis clients, so the SSH tunnel has to be
        // resolved here too. resolveTarget reuses the connection's existing
        // tunnel rather than opening one per queue.
        const target = await sshTunnelManager.resolveTarget(connectionId, config);

        // Create Queue with connection configuration instead of sharing connection object
        // This ensures each Queue has its own Redis connection
        const queueOptions = {
            // Must match the app's own prefix, or retry/remove/clean would act
            // on bull:<queue>:* keys that don't exist.
            prefix: resolvePrefix(config),
            // new Queue() otherwise HMSETs <prefix>:<queue>:meta with its own
            // `version` and `opts.maxLenEvents` (10000), overwriting the
            // app's BullMQ version and its events-stream length just because
            // the dashboard looked at the queue.
            skipMetasUpdate: true,
            connection: {
                host: target.host,
                port: target.port,
                db: config.database || 0,
                maxRetriesPerRequest: 3,
                connectTimeout: config.connect_timeout || 10000,
                // Give up after a few attempts instead of reconnecting forever
                // against an unreachable host (avoids endless ETIMEDOUT spam).
                retryStrategy: (times) => {
                    if (times > 3) return null;
                    return Math.min(times * 50, 2000);
                },
            }
        };

        // Add password if provided
        if (config.password) {
            const { decrypt } = await import('../utils/encryption.js');
            queueOptions.connection.password = decrypt(config.password);
        }

        // Add TLS if enabled
        if (config.tls) {
            queueOptions.connection.tls = {};
            if (config.tls_cert) queueOptions.connection.tls.cert = config.tls_cert;
            if (config.tls_key) queueOptions.connection.tls.key = config.tls_key;
            if (config.tls_ca) queueOptions.connection.tls.ca = config.tls_ca;
            // Certificate is issued for the real host, not the tunnel's loopback.
            if (target.tunnelled) queueOptions.connection.tls.servername = config.host;
        }

        const queue = new Queue(queueName, queueOptions);

        // BullMQ creates its own ioredis client internally. Attach an error
        // handler so failed (re)connects don't surface as unhandled error events.
        queue.on('error', (err) => {
            console.error(
                `[Queue:${queueName}] Redis error on ${config.host}:${config.port}: ${err.code || err.message}`
            );
        });

        this.queues.set(queueKey, queue);

        return queue;
    }

    /**
     * Drops every cached Queue for a connection. Needed whenever the connection
     * config changes or its SSH tunnel dies, since cached Queues hold their own
     * Redis clients pointed at the old credentials / old tunnel port.
     */
    async closeQueuesForConnection(connectionId) {
        const prefix = `${connectionId}:`;

        for (const [queueKey, queue] of [...this.queues.entries()]) {
            if (!queueKey.startsWith(prefix)) continue;
            this.queues.delete(queueKey);
            try {
                await queue.close();
            } catch (error) {
                console.error(`[Queue] Failed to close ${queueKey}: ${error.message}`);
            }
        }

        for (const [queueKey, queueEvents] of [...this.queueEvents.entries()]) {
            if (!queueKey.startsWith(prefix)) continue;
            this.queueEvents.delete(queueKey);
            try {
                await queueEvents.close();
            } catch (error) {
                console.error(`[QueueEvents] Failed to close ${queueKey}: ${error.message}`);
            }
        }

        this.queueListCache.delete(String(connectionId));
        this.queueListInflight.delete(String(connectionId));
    }

    closeQueue(connectionId, queueName) {
        const queueKey = `${connectionId}:${queueName}`;
        if (this.queues.has(queueKey)) {
            const queue = this.queues.get(queueKey);
            queue.close();
            this.queues.delete(queueKey);
        }
    }

    async closeAll() {
        for (const queue of this.queues.values()) {
            await queue.close();
        }
        for (const queueEvents of this.queueEvents.values()) {
            await queueEvents.close();
        }
        this.queues.clear();
        this.queueEvents.clear();
    }
}

const featureModules = [
    discoveryMethods,
    jobMethods,
    throughputMethods,
    diagnosticMethods,
    failureMethods,
    actionMethods,
    redisInfoMethods,
    inspectorMethods,
    debugToolMethods,
];

// Fail at startup, not at call time, if two modules define the same method.
const seen = new Set(Object.getOwnPropertyNames(QueueManager.prototype));
for (const methods of featureModules) {
    for (const name of Object.keys(methods)) {
        if (seen.has(name)) throw new Error(`QueueManager: duplicate method "${name}"`);
        seen.add(name);
    }
    Object.assign(QueueManager.prototype, methods);
}
guardWrites(QueueManager.prototype);

export { QueueManager };
export default new QueueManager();
