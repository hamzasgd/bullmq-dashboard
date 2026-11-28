import express from 'express';
import db from '../config/database.js';

const router = express.Router();

// Get alert settings for a connection
router.get('/:connectionId/alerts', async (req, res) => {
    try {
        const { connectionId } = req.params;

        let settings = db.prepare(
            'SELECT * FROM alert_settings WHERE connection_id = ?'
        ).get(connectionId);

        // If no settings exist, create default ones
        if (!settings) {
            const result = db.prepare(
                'INSERT INTO alert_settings (connection_id, memory_threshold, enabled) VALUES (?, ?, ?)'
            ).run(connectionId, 90, 0);

            settings = db.prepare('SELECT * FROM alert_settings WHERE id = ?').get(result.lastInsertRowid);
        }

        res.json(settings);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Update alert settings
router.put('/:connectionId/alerts', async (req, res) => {
    try {
        const { connectionId } = req.params;
        const {
            slack_webhook_url,
            memory_threshold,
            enabled,
            backlog_threshold,
            failure_rate_threshold,
            backlog_growth_samples,
            alert_on_stalled,
            alert_on_no_workers,
        } = req.body;

        // Queue rules: clamp to sane ranges; 0 disables a rule.
        const backlogThreshold = Math.max(0, parseInt(backlog_threshold) || 0);
        const failureRate = Math.min(100, Math.max(0, parseFloat(failure_rate_threshold) || 0));
        const growthSamples = Math.min(20, Math.max(0, parseInt(backlog_growth_samples) || 0));

        // Check if settings exist
        let settings = db.prepare(
            'SELECT * FROM alert_settings WHERE connection_id = ?'
        ).get(connectionId);

        if (settings) {
            // Update existing settings
            db.prepare(`
                UPDATE alert_settings 
                SET slack_webhook_url = ?, 
                    memory_threshold = ?, 
                    enabled = ?,
                    backlog_threshold = ?,
                    failure_rate_threshold = ?,
                    backlog_growth_samples = ?,
                    alert_on_stalled = ?,
                    alert_on_no_workers = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE connection_id = ?
            `).run(
                slack_webhook_url, memory_threshold, enabled ? 1 : 0,
                backlogThreshold, failureRate, growthSamples,
                alert_on_stalled ? 1 : 0, alert_on_no_workers ? 1 : 0,
                connectionId
            );
        } else {
            // Create new settings
            db.prepare(`
                INSERT INTO alert_settings (
                    connection_id, slack_webhook_url, memory_threshold, enabled,
                    backlog_threshold, failure_rate_threshold, backlog_growth_samples,
                    alert_on_stalled, alert_on_no_workers
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                connectionId, slack_webhook_url, memory_threshold, enabled ? 1 : 0,
                backlogThreshold, failureRate, growthSamples,
                alert_on_stalled ? 1 : 0, alert_on_no_workers ? 1 : 0
            );
        }

        // Get updated settings
        settings = db.prepare(
            'SELECT * FROM alert_settings WHERE connection_id = ?'
        ).get(connectionId);

        res.json(settings);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Test webhook
router.post('/:connectionId/alerts/test', async (req, res) => {
    try {
        const { connectionId } = req.params;
        const axios = (await import('axios')).default;
        const queueManager = (await import('../services/QueueManager.js')).default;

        const settings = db.prepare(
            'SELECT * FROM alert_settings WHERE connection_id = ?'
        ).get(connectionId);

        if (!settings || !settings.slack_webhook_url) {
            return res.status(400).json({ error: 'No webhook URL configured' });
        }

        const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);

        // Get actual Redis stats for the test message
        let redisInfo;
        try {
            redisInfo = await queueManager.getRedisInfo(parseInt(connectionId), connection);
        } catch (error) {
            console.error('Failed to get Redis info for test alert:', error);
        }

        const memoryUsagePercent = redisInfo?.memory.total_system_memory
            ? ((redisInfo.memory.used_memory / redisInfo.memory.total_system_memory) * 100).toFixed(2)
            : 'N/A';

        // Send enhanced test message
        const message = {
            text: `✅ Test Alert from BullMQ Dashboard - ${connection.name}`,
            blocks: [
                {
                    type: 'header',
                    text: {
                        type: 'plain_text',
                        text: '✅ Test Alert - BullMQ Dashboard',
                        emoji: true
                    }
                },
                {
                    type: 'section',
                    text: {
                        type: 'mrkdwn',
                        text: `*Success!* Your Slack webhook is configured correctly for *${connection.name}*. :tada:\n\nYou'll receive alerts here when Redis memory usage exceeds *${settings.memory_threshold}%*.`
                    }
                },
                {
                    type: 'divider'
                },
                {
                    type: 'section',
                    text: {
                        type: 'mrkdwn',
                        text: '*Current Redis Status*'
                    }
                },
                {
                    type: 'section',
                    fields: redisInfo ? [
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
                            text: `*Memory Usage:*\n${memoryUsagePercent}% (${redisInfo.memory.used_memory_human} / ${redisInfo.memory.total_system_memory_human})`
                        },
                        {
                            type: 'mrkdwn',
                            text: `*Alert Threshold:*\n${settings.memory_threshold}%`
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
                            text: `*Connected Clients:*\n${redisInfo.clients.connected_clients}`
                        }
                    ] : [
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
                            text: `*Alert Threshold:*\n${settings.memory_threshold}%`
                        },
                        {
                            type: 'mrkdwn',
                            text: `*Status:*\nMonitoring Active ✓`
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
                        text: '*What happens next?*\n• Monitoring checks every 60 seconds\n• Alerts sent when memory > ' + settings.memory_threshold + '%\n• 30-minute cooldown between alerts\n• Rich formatted messages with actionable insights'
                    }
                },
                {
                    type: 'context',
                    elements: [
                        {
                            type: 'mrkdwn',
                            text: `Test sent at <!date^${Math.floor(Date.now() / 1000)}^{date_pretty} at {time}|${new Date().toISOString()}> | BullMQ Dashboard`
                        }
                    ]
                }
            ],
            attachments: redisInfo ? [
                {
                    color: memoryUsagePercent >= 90 ? '#dc2626' :
                        memoryUsagePercent >= 80 ? '#f59e0b' : '#10b981',
                    fields: [
                        {
                            title: 'Memory Health',
                            value: memoryUsagePercent >= 90 ? '🚨 Would trigger CRITICAL alert' :
                                memoryUsagePercent >= 80 ? '⚠️ Would trigger WARNING alert' :
                                    '✅ Healthy - No alerts',
                            short: true
                        },
                        {
                            title: 'Fragmentation Ratio',
                            value: redisInfo.memory.mem_fragmentation_ratio.toFixed(2),
                            short: true
                        }
                    ]
                }
            ] : []
        };

        await axios.post(settings.slack_webhook_url, message);

        res.json({ success: true, message: 'Test alert sent successfully' });
    } catch (error) {
        res.status(500).json({ error: error.message, message: 'Failed to send test alert' });
    }
});

export default router;
