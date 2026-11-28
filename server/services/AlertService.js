import axios from 'axios';
import db from '../config/database.js';
import queueManager from './QueueManager.js';

// Queue rules share the memory-alert cooldown but are tracked per
// (connection, rule, queue) so one noisy queue can't mute the others.
const QUEUE_RULE_COOLDOWN_MS = 30 * 60 * 1000;

const getCooldown = db.prepare(
    'SELECT last_sent_at FROM alert_cooldowns WHERE connection_id = ? AND rule_key = ?'
);
const setCooldown = db.prepare(`
    INSERT INTO alert_cooldowns (connection_id, rule_key, last_sent_at)
    VALUES (?, ?, ?)
    ON CONFLICT (connection_id, rule_key)
    DO UPDATE SET last_sent_at = excluded.last_sent_at
`);
const recentBacklogStmt = db.prepare(`
    SELECT backlog FROM queue_snapshots
    WHERE connection_id = ? AND queue_name = ?
    ORDER BY captured_at DESC
    LIMIT ?
`);

class AlertService {
    constructor() {
        this.alertCooldown = 30 * 60 * 1000; // 30 minutes cooldown between alerts
        this.monitoringInterval = null;
    }

    // --- queue rules -------------------------------------------------------

    onCooldown(connectionId, ruleKey, now) {
        const row = getCooldown.get(connectionId, ruleKey);
        return !!row && now - row.last_sent_at < QUEUE_RULE_COOLDOWN_MS;
    }

    /**
     * Evaluate queue-level rules against a fresh throughput sample.
     * Called by the metrics sampler so both share one Redis pass.
     *
     * @param {object} connection
     * @param {Array}  stats      Output of QueueManager.getThroughput
     * @param {object|null} workerInfo Output of QueueManager.getWorkers
     */
    async evaluateQueueRules(connection, stats, workerInfo) {
        const settings = db.prepare(
            'SELECT * FROM alert_settings WHERE connection_id = ? AND enabled = 1'
        ).get(connection.id);

        if (!settings || !settings.slack_webhook_url) return;

        const now = Date.now();
        const findings = [];

        for (const queue of stats) {
            const backlog = queue.backlog.total;
            const processed = queue.events.completed + queue.events.failed;

            // 1. Absolute backlog size
            if (settings.backlog_threshold > 0 && backlog >= settings.backlog_threshold) {
                findings.push({
                    rule: 'backlog',
                    queue: queue.name,
                    severity: 'warning',
                    detail: `backlog ${backlog.toLocaleString()} ≥ threshold ${Number(settings.backlog_threshold).toLocaleString()}`
                        + (queue.eta.atNetRateMs
                            ? ` · clearing in ~${Math.round(queue.eta.atNetRateMs / 60000)} min`
                            : ' · not currently clearing'),
                });
            }

            // 2. Failure rate over the sampled window
            if (settings.failure_rate_threshold > 0 && processed > 0) {
                const failureRate = (queue.events.failed / processed) * 100;
                if (failureRate >= settings.failure_rate_threshold) {
                    findings.push({
                        rule: 'failure-rate',
                        queue: queue.name,
                        severity: 'danger',
                        detail: `${failureRate.toFixed(1)}% of ${processed} processed jobs failed`
                            + ` (threshold ${settings.failure_rate_threshold}%)`,
                    });
                }
            }

            // 3. Jobs queued but nothing being processed
            if (settings.alert_on_stalled && queue.state === 'stalled') {
                findings.push({
                    rule: 'stalled',
                    queue: queue.name,
                    severity: 'danger',
                    detail: `${backlog.toLocaleString()} job(s) queued but zero throughput in the last`
                        + ` ${Math.round(queue.window.effectiveMs / 60000)} min`,
                });
            }

            // 4. Backlog with no worker attached
            if (settings.alert_on_no_workers && workerInfo?.supported && backlog > 0) {
                const attached = workerInfo.byQueue[queue.name]?.workers.length || 0;
                if (attached === 0) {
                    findings.push({
                        rule: 'no-workers',
                        queue: queue.name,
                        severity: 'danger',
                        detail: `${backlog.toLocaleString()} job(s) queued with no worker connected`,
                    });
                }
            }

            // 5. Backlog rising across consecutive samples
            const growthSamples = settings.backlog_growth_samples || 0;
            if (growthSamples > 1 && backlog > 0) {
                // Newest first from SQL, so reverse to compare chronologically.
                const history = recentBacklogStmt
                    .all(connection.id, queue.name, growthSamples)
                    .map(r => r.backlog)
                    .reverse();

                if (history.length >= growthSamples) {
                    let strictlyRising = true;
                    for (let i = 1; i < history.length; i++) {
                        if (history[i] <= history[i - 1]) { strictlyRising = false; break; }
                    }
                    if (strictlyRising) {
                        findings.push({
                            rule: 'backlog-growth',
                            queue: queue.name,
                            severity: 'warning',
                            detail: `backlog rose ${growthSamples} samples in a row`
                                + ` (${history[0].toLocaleString()} → ${history[history.length - 1].toLocaleString()})`,
                        });
                    }
                }
            }
        }

        if (findings.length === 0) return;

        // Respect a per-rule-per-queue cooldown, then batch whatever is left
        // into one Slack message so a broad incident doesn't spam the channel.
        const sendable = findings.filter(f => !this.onCooldown(connection.id, `${f.rule}:${f.queue}`, now));
        if (sendable.length === 0) return;

        try {
            await this.sendQueueAlert(connection, settings, sendable);
            for (const finding of sendable) {
                setCooldown.run(connection.id, `${finding.rule}:${finding.queue}`, now);
            }
            console.log(`Queue alert sent for ${connection.name}: ${sendable.length} finding(s)`);
        } catch (error) {
            console.error(`Failed to send queue alert for ${connection.name}: ${error.message}`);
        }
    }

    async sendQueueAlert(connection, settings, findings) {
        const worst = findings.some(f => f.severity === 'danger') ? 'DANGER' : 'WARNING';
        const emoji = worst === 'DANGER' ? '🚨' : '⚠️';
        const labels = {
            backlog: 'Backlog threshold',
            'failure-rate': 'Failure rate',
            stalled: 'Stalled queue',
            'no-workers': 'No workers attached',
            'backlog-growth': 'Backlog growing',
        };

        const lines = findings.map(f =>
            `• *${f.queue}* — ${labels[f.rule] || f.rule}: ${f.detail}`
        ).join('\n');

        const message = {
            text: `${emoji} Queue Alert: ${connection.name} - ${worst}`,
            blocks: [
                {
                    type: 'header',
                    text: { type: 'plain_text', text: `${emoji} Queue Alert - ${worst}`, emoji: true },
                },
                {
                    type: 'section',
                    text: {
                        type: 'mrkdwn',
                        text: `*${connection.name}* (\`${connection.host}:${connection.port}\`)`
                            + ` reported ${findings.length} queue issue(s):`,
                    },
                },
                { type: 'section', text: { type: 'mrkdwn', text: lines } },
                {
                    type: 'context',
                    elements: [{
                        type: 'mrkdwn',
                        text: `Detected at <!date^${Math.floor(Date.now() / 1000)}^{date_pretty} at {time}|${new Date().toISOString()}>`
                            + ' | 30-minute cooldown per queue and rule | BullMQ Dashboard',
                    }],
                },
            ],
            attachments: [{
                color: worst === 'DANGER' ? '#dc2626' : '#f59e0b',
                footer: 'BullMQ Dashboard Alert System',
                ts: Math.floor(Date.now() / 1000),
            }],
        };

        await axios.post(settings.slack_webhook_url, message);
    }

    startMonitoring() {
        // Check every 60 seconds
        this.monitoringInterval = setInterval(() => {
            this.checkAllConnections();
        }, 60000);

        console.log('Alert monitoring service started');
    }

    stopMonitoring() {
        if (this.monitoringInterval) {
            clearInterval(this.monitoringInterval);
            this.monitoringInterval = null;
        }
    }

    async checkAllConnections() {
        try {
            const connections = db.prepare('SELECT * FROM connections').all();

            for (const connection of connections) {
                await this.checkConnection(connection);
            }
        } catch (error) {
            console.error('Error checking connections:', error);
        }
    }

    async checkConnection(connection) {
        try {
            // Get alert settings for this connection
            const settings = db.prepare(
                'SELECT * FROM alert_settings WHERE connection_id = ? AND enabled = 1'
            ).get(connection.id);

            if (!settings || !settings.slack_webhook_url) {
                return; // No alert configured
            }

            // Get Redis info
            const redisInfo = await queueManager.getRedisInfo(connection.id, connection);

            // Calculate memory usage percentage
            const memoryUsagePercent = redisInfo.memory.total_system_memory
                ? (redisInfo.memory.used_memory / redisInfo.memory.total_system_memory) * 100
                : 0;

            // Check if threshold exceeded
            if (memoryUsagePercent >= settings.memory_threshold) {
                await this.sendAlert(connection, settings, redisInfo, memoryUsagePercent);
            }
        } catch (error) {
            console.error(`Error checking connection ${connection.name}:`, error);
        }
    }

    async sendAlert(connection, settings, redisInfo, memoryUsagePercent) {
        try {
            // Check cooldown
            if (settings.last_alert_sent) {
                const lastAlert = new Date(settings.last_alert_sent).getTime();
                const now = Date.now();
                if (now - lastAlert < this.alertCooldown) {
                    return; // Still in cooldown period
                }
            }

            // Determine severity
            const severity = memoryUsagePercent >= 95 ? 'CRITICAL' :
                memoryUsagePercent >= 90 ? 'DANGER' : 'WARNING';
            const emoji = memoryUsagePercent >= 95 ? '🚨' :
                memoryUsagePercent >= 90 ? '⚠️' : '⚡';
            const color = memoryUsagePercent >= 95 ? '#dc2626' :
                memoryUsagePercent >= 90 ? '#ef4444' : '#f59e0b';

            // Calculate additional metrics
            const memoryUsedMB = (redisInfo.memory.used_memory / (1024 * 1024)).toFixed(2);
            const memoryTotalMB = (redisInfo.memory.total_system_memory / (1024 * 1024)).toFixed(2);
            const memoryAvailableMB = (memoryTotalMB - memoryUsedMB).toFixed(2);

            // Prepare Slack message
            const message = {
                text: `${emoji} Redis Memory Alert: ${connection.name} - ${severity}`,
                blocks: [
                    {
                        type: 'header',
                        text: {
                            type: 'plain_text',
                            text: `${emoji} Redis Memory Alert - ${severity}`,
                            emoji: true
                        }
                    },
                    {
                        type: 'section',
                        text: {
                            type: 'mrkdwn',
                            text: severity === 'CRITICAL'
                                ? `*🚨 IMMEDIATE ACTION REQUIRED*\n\nRedis server *${connection.name}* is critically low on memory at *${memoryUsagePercent}%*.\n\n*Risks:* Connection errors, data loss, and service disruption may occur.`
                                : severity === 'DANGER'
                                    ? `*⚠️ URGENT: High Memory Usage*\n\nRedis server *${connection.name}* memory usage has reached *${memoryUsagePercent}%*.\n\n*Action needed:* Clean old jobs or increase memory limit soon.`
                                    : `*⚡ WARNING: Elevated Memory Usage*\n\nRedis server *${connection.name}* memory usage is at *${memoryUsagePercent}%*.\n\n*Recommendation:* Consider cleaning completed/failed jobs.`
                        }
                    },
                    {
                        type: 'divider'
                    },
                    {
                        type: 'section',
                        text: {
                            type: 'mrkdwn',
                            text: '*Memory Details*'
                        }
                    },
                    {
                        type: 'section',
                        fields: [
                            {
                                type: 'mrkdwn',
                                text: `*Current Usage:*\n${memoryUsagePercent}%`
                            },
                            {
                                type: 'mrkdwn',
                                text: `*Threshold:*\n${settings.memory_threshold}%`
                            },
                            {
                                type: 'mrkdwn',
                                text: `*Used Memory:*\n${redisInfo.memory.used_memory_human} (${memoryUsedMB} MB)`
                            },
                            {
                                type: 'mrkdwn',
                                text: `*Total Memory:*\n${redisInfo.memory.total_system_memory_human} (${memoryTotalMB} MB)`
                            },
                            {
                                type: 'mrkdwn',
                                text: `*Available:*\n${memoryAvailableMB} MB`
                            },
                            {
                                type: 'mrkdwn',
                                text: `*Peak Usage:*\n${redisInfo.memory.used_memory_peak_human}`
                            },
                            {
                                type: 'mrkdwn',
                                text: `*Fragmentation:*\n${redisInfo.memory.mem_fragmentation_ratio.toFixed(2)}`
                            },
                            {
                                type: 'mrkdwn',
                                text: `*RSS Memory:*\n${redisInfo.memory.used_memory_rss_human}`
                            }
                        ]
                    },
                    {
                        type: 'divider'
                    },
                    {
                        type: 'section',
                        text: {
                            type: 'mrkdwn',
                            text: '*Server & Performance*'
                        }
                    },
                    {
                        type: 'section',
                        fields: [
                            {
                                type: 'mrkdwn',
                                text: `*Connection:*\n${connection.name}`
                            },
                            {
                                type: 'mrkdwn',
                                text: `*Host:*\n\`${connection.host}:${connection.port}\``
                            },
                            {
                                type: 'mrkdwn',
                                text: `*Redis Version:*\nv${redisInfo.server.version}`
                            },
                            {
                                type: 'mrkdwn',
                                text: `*Uptime:*\n${redisInfo.server.uptime_days}d ${redisInfo.server.uptime_hours}h`
                            },
                            {
                                type: 'mrkdwn',
                                text: `*Operations/sec:*\n${redisInfo.stats.instantaneous_ops_per_sec.toLocaleString()}`
                            },
                            {
                                type: 'mrkdwn',
                                text: `*Total Commands:*\n${redisInfo.stats.total_commands_processed.toLocaleString()}`
                            },
                            {
                                type: 'mrkdwn',
                                text: `*Connected Clients:*\n${redisInfo.clients.connected_clients}`
                            },
                            {
                                type: 'mrkdwn',
                                text: `*Blocked Clients:*\n${redisInfo.clients.blocked_clients}`
                            }
                        ]
                    },
                    {
                        type: 'divider'
                    },
                    {
                        type: 'section',
                        text: {
                            type: 'mrkdwn',
                            text: severity === 'CRITICAL'
                                ? '*Recommended Actions (URGENT):*\n\n1. 🧹 *Clean old jobs immediately* - Remove completed/failed jobs from BullMQ queues\n2. 📊 *Check queue sizes* - Identify queues with excessive job counts\n3. 🔧 *Increase Redis memory* - Scale up Redis instance if possible\n4. 🚨 *Monitor closely* - Watch for connection errors in application logs\n5. 💾 *Consider persistence settings* - Review RDB/AOF configuration'
                                : severity === 'DANGER'
                                    ? '*Recommended Actions:*\n\n1. 🧹 *Clean completed jobs* - Use BullMQ Dashboard to remove old jobs\n2. 📊 *Review queue retention* - Adjust job retention policies\n3. 🔧 *Plan memory upgrade* - Consider scaling Redis instance\n4. 📈 *Monitor trends* - Track memory growth patterns'
                                    : '*Recommended Actions:*\n\n1. 🧹 *Schedule cleanup* - Plan to clean old completed/failed jobs\n2. 📊 *Review job retention* - Check if retention policies are appropriate\n3. 📈 *Monitor growth* - Keep an eye on memory trends'
                        }
                    },
                    {
                        type: 'context',
                        elements: [
                            {
                                type: 'mrkdwn',
                                text: `Alert triggered at <!date^${Math.floor(Date.now() / 1000)}^{date_pretty} at {time}|${new Date().toISOString()}> | Next alert in 30 minutes (if issue persists) | BullMQ Dashboard`
                            }
                        ]
                    }
                ],
                attachments: [
                    {
                        color: color,
                        fields: [
                            {
                                title: 'Network I/O',
                                value: `In: ${(redisInfo.stats.total_net_input_bytes / (1024 * 1024)).toFixed(2)} MB\nOut: ${(redisInfo.stats.total_net_output_bytes / (1024 * 1024)).toFixed(2)} MB`,
                                short: true
                            },
                            {
                                title: 'Connections',
                                value: `Total: ${redisInfo.stats.total_connections_received.toLocaleString()}\nRejected: ${redisInfo.stats.rejected_connections}`,
                                short: true
                            }
                        ],
                        footer: 'BullMQ Dashboard Alert System',
                        footer_icon: 'https://raw.githubusercontent.com/taskforcesh/bullmq/master/docs/gitbook/.gitbook/assets/logo_transparent.png',
                        ts: Math.floor(Date.now() / 1000)
                    }
                ]
            };

            // Send to Slack
            await axios.post(settings.slack_webhook_url, message);

            // Update last alert sent time
            db.prepare(
                'UPDATE alert_settings SET last_alert_sent = CURRENT_TIMESTAMP WHERE id = ?'
            ).run(settings.id);

            console.log(`Alert sent for connection ${connection.name} (${memoryUsagePercent.toFixed(2)}% memory)`);
        } catch (error) {
            console.error('Error sending Slack alert:', error.message);
        }
    }
}

export default new AlertService();
