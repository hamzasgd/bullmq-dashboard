import { usePermissions } from '../utils/permissions';
import { useState, useEffect } from 'react';
import { api } from '../utils/api';
import { useToast } from './Toast';
import { Bell, Info } from 'lucide-react';

export default function AlertSettings({ connectionId, connectionName }) {
    const { isAdmin } = usePermissions();
    const [settings, setSettings] = useState(null);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [testing, setTesting] = useState(false);
    const toast = useToast();

    useEffect(() => {
        if (connectionId) {
            loadSettings();
        }
    }, [connectionId]);

    const loadSettings = async () => {
        try {
            const data = await api.getAlertSettings(connectionId);
            setSettings(data);
        } catch (error) {
            console.error('Failed to load alert settings:', error);
            toast.error('Failed to load alert settings');
        } finally {
            setLoading(false);
        }
    };

    const handleSave = async () => {
        setSaving(true);
        try {
            await api.updateAlertSettings(connectionId, settings);
            toast.success('Alert settings saved successfully');
        } catch (error) {
            console.error('Failed to save alert settings:', error);
            toast.error('Failed to save alert settings');
        } finally {
            setSaving(false);
        }
    };

    const handleTest = async () => {
        if (!settings.slack_webhook_url) {
            toast.error('Please enter a Slack webhook URL first');
            return;
        }

        setTesting(true);
        try {
            await api.testWebhook(connectionId);
            toast.success('Test alert sent! Check your Slack channel.');
        } catch (error) {
            console.error('Failed to send test alert:', error);
            toast.error('Failed to send test alert. Check your webhook URL.');
        } finally {
            setTesting(false);
        }
    };

    if (loading) {
        return (
            <div className="card">
                <h4>Alert Settings</h4>
                <div className="spinner"></div>
            </div>
        );
    }

    if (!settings) return null;

    return (
        <div className="card">
            <h4 style={{ marginBottom: '1rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <Bell size={18} /> Alert Settings
            </h4>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.875rem', marginBottom: '1.5rem' }}>
                Configure Slack notifications for {connectionName}
            </p>

            <div className="form-group">
                <label className="form-label">
                    Slack Webhook URL
                    <a
                        href="https://api.slack.com/messaging/webhooks"
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ marginLeft: '0.5rem', fontSize: '0.8125rem', color: 'var(--accent-primary)' }}
                    >
                        (How to get a webhook URL)
                    </a>
                </label>
                <input
                    type="url"
                    className="form-input"
                    placeholder="https://hooks.slack.com/services/..."
                    value={settings.slack_webhook_url || ''}
                    onChange={(e) => setSettings({ ...settings, slack_webhook_url: e.target.value })}
                />
                <small style={{ color: 'var(--text-tertiary)', fontSize: '0.8125rem', marginTop: '0.25rem', display: 'block' }}>
                    Get your webhook URL from Slack's Incoming Webhooks app
                </small>
            </div>

            <div className="form-group">
                <label className="form-label">
                    Memory Threshold (%)
                </label>
                <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
                    <input
                        type="range"
                        min="50"
                        max="95"
                        step="5"
                        value={settings.memory_threshold || 90}
                        onChange={(e) => setSettings({ ...settings, memory_threshold: parseInt(e.target.value) })}
                        style={{ flex: 1 }}
                    />
                    <span style={{
                        minWidth: '60px',
                        fontWeight: '600',
                        fontSize: '1.25rem',
                        color: settings.memory_threshold >= 90 ? 'var(--accent-error)' :
                            settings.memory_threshold >= 80 ? 'var(--accent-warning)' :
                                'var(--accent-success)'
                    }}>
                        {settings.memory_threshold}%
                    </span>
                </div>
                <small style={{ color: 'var(--text-tertiary)', fontSize: '0.8125rem', marginTop: '0.25rem', display: 'block' }}>
                    Alert when Redis memory usage exceeds this threshold
                </small>
            </div>

            <div
                style={{
                    borderTop: '1px solid var(--border-color)',
                    paddingTop: '1.25rem',
                    marginBottom: '1.25rem',
                }}
            >
                <h5 style={{ margin: '0 0 0.25rem' }}>Queue rules</h5>
                <p style={{ color: 'var(--text-tertiary)', fontSize: '0.8125rem', marginBottom: '1rem' }}>
                    Evaluated against the per-minute snapshots. Set a threshold to 0 to disable that rule.
                    Cooldown is tracked per queue and per rule.
                </p>

                <div className="form-group">
                    <label className="form-label">Backlog threshold (jobs)</label>
                    <input
                        type="number"
                        min="0"
                        className="form-input"
                        placeholder="0 (disabled)"
                        value={settings.backlog_threshold ?? 0}
                        onChange={(e) => setSettings({ ...settings, backlog_threshold: e.target.value })}
                    />
                    <small style={{ color: 'var(--text-tertiary)', fontSize: '0.8125rem', marginTop: '0.25rem', display: 'block' }}>
                        Alert when any queue has at least this many jobs waiting, delayed or active
                    </small>
                </div>

                <div className="form-group">
                    <label className="form-label">Failure rate threshold (%)</label>
                    <input
                        type="number"
                        min="0"
                        max="100"
                        step="0.5"
                        className="form-input"
                        placeholder="0 (disabled)"
                        value={settings.failure_rate_threshold ?? 0}
                        onChange={(e) => setSettings({ ...settings, failure_rate_threshold: e.target.value })}
                    />
                    <small style={{ color: 'var(--text-tertiary)', fontSize: '0.8125rem', marginTop: '0.25rem', display: 'block' }}>
                        Share of recently processed jobs that failed, per queue
                    </small>
                </div>

                <div className="form-group">
                    <label className="form-label">Backlog growth (consecutive samples)</label>
                    <input
                        type="number"
                        min="0"
                        max="20"
                        className="form-input"
                        placeholder="0 (disabled)"
                        value={settings.backlog_growth_samples ?? 0}
                        onChange={(e) => setSettings({ ...settings, backlog_growth_samples: e.target.value })}
                    />
                    <small style={{ color: 'var(--text-tertiary)', fontSize: '0.8125rem', marginTop: '0.25rem', display: 'block' }}>
                        Alert when the backlog rises this many samples in a row (1 sample = 1 minute)
                    </small>
                </div>

                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer', marginBottom: '0.75rem' }}>
                    <input
                        type="checkbox"
                        className="form-checkbox"
                        checked={!!settings.alert_on_stalled}
                        onChange={(e) => setSettings({ ...settings, alert_on_stalled: e.target.checked })}
                    />
                    <span className="form-label" style={{ marginBottom: 0 }}>
                        Alert on stalled queues (jobs queued, zero throughput)
                    </span>
                </label>

                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
                    <input
                        type="checkbox"
                        className="form-checkbox"
                        checked={!!settings.alert_on_no_workers}
                        onChange={(e) => setSettings({ ...settings, alert_on_no_workers: e.target.checked })}
                    />
                    <span className="form-label" style={{ marginBottom: 0 }}>
                        Alert when a queue has a backlog but no worker attached
                    </span>
                </label>
            </div>

            <div className="form-group">
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
                    <input
                        type="checkbox"
                        className="form-checkbox"
                        checked={settings.enabled}
                        onChange={(e) => setSettings({ ...settings, enabled: e.target.checked })}
                    />
                    <span className="form-label" style={{ marginBottom: 0 }}>Enable Alerts</span>
                </label>
                <small style={{ color: 'var(--text-tertiary)', fontSize: '0.8125rem', marginTop: '0.25rem', display: 'block', marginLeft: '1.75rem' }}>
                    Alerts are checked every 60 seconds with a 30-minute cooldown between notifications
                </small>
            </div>

            {settings.last_alert_sent && (
                <div className="alert alert-info" style={{ marginTop: '1rem' }}>
                    <strong style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <Info size={16} /> Last Alert Sent:
                    </strong>
                    <div style={{ marginTop: '0.25rem', fontSize: '0.875rem' }}>
                        {new Date(settings.last_alert_sent).toLocaleString()}
                    </div>
                </div>
            )}

            {!isAdmin && <p className="text-sm" style={{ marginTop: '1.5rem', color: 'var(--text-tertiary)' }}>Only admins can change alert settings.</p>}
            {isAdmin && <div style={{ display: 'flex', gap: '1rem', marginTop: '1.5rem' }}>
                <button
                    onClick={handleSave}
                    disabled={saving}
                    className="btn btn-primary"
                >
                    {saving ? 'Saving...' : 'Save Settings'}
                </button>
                <button
                    onClick={handleTest}
                    disabled={testing || !settings.slack_webhook_url}
                    className="btn btn-secondary"
                >
                    {testing ? 'Sending...' : 'Send Test Alert'}
                </button>
            </div>}
        </div>
    );
}
