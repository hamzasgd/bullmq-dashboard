import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Monitor, Bell, Target } from 'lucide-react';
import { useToast } from './Toast';
import PrometheusSettings from './PrometheusSettings';
import AgentKeysSettings from './AgentKeysSettings';
import { usePermissions } from '../utils/permissions';
import { getUserSettings, formatTimestamp } from '../utils/dateUtils';
import LookPicker from './LookPicker';

// Only settings that do something. The look and display preferences are per browser and
// apply at once; alerting lives on each connection; server settings (the
// Prometheus endpoint) are admin-only.
const muted = { color: 'var(--text-tertiary)' };

export default function SettingsPage() {
    const { isAdmin } = usePermissions();
    const toast = useToast();
    const [timezone, setTimezone] = useState(() => getUserSettings()?.timezone || 'local');
    const saveTimezone = (value) => {
        setTimezone(value);
        const current = getUserSettings() || {};
        localStorage.setItem('appSettings', JSON.stringify({ ...current, timezone: value }));
        toast.success(value === 'UTC' ? 'Times now shown in UTC' : 'Times now shown in your local time');
    };

    return (
        <div>
            <div className="mb-4">
                <h1 style={{ marginBottom: '0.5rem' }}>Settings</h1>
                <p className="text-sm" style={muted}>How the dashboard looks in this browser, and where to find alerting and integrations.</p>
            </div>

            <div className="card mb-4">
                <h3 style={{ marginBottom: '0.35rem' }}>Look</h3>
                <LookPicker onChange={(option) => toast.success(`Look set to ${option.name}`)} />
            </div>

            <div className="card mb-4">
                <h3 style={{ marginBottom: '1rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <Monitor size={20} aria-hidden="true" /> Display
                </h3>
                <div className="form-group" style={{ maxWidth: 420 }}>
                    <label className="form-label" htmlFor="settings-timezone">Show times in</label>
                    <select id="settings-timezone" className="form-select" value={timezone} onChange={(e) => saveTimezone(e.target.value)}>
                        <option value="local">My local time</option>
                        <option value="UTC">UTC</option>
                    </select>
                    <p className="text-xs" style={{ ...muted, marginTop: '0.35rem' }}>
                        Example: {formatTimestamp(Date.now())}. Saved in this browser only.
                    </p>
                </div>
            </div>

            <div className="card mb-4">
                <h3 style={{ marginBottom: '1rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <Bell size={20} aria-hidden="true" /> Alerts and SLOs
                </h3>
                <p className="text-sm" style={{ ...muted, marginBottom: '0.75rem' }}>
                    Alerting is set per connection, so each Redis can notify its own Slack channel with its own thresholds.
                </p>
                <ul className="text-sm" style={{ margin: 0, paddingLeft: '1.2rem', color: 'var(--text-secondary)', lineHeight: 1.8 }}>
                    <li><strong>Alerts</strong> (Slack, memory, backlog, failure rate, stalled queues, no workers): open a connection, then the <Bell size={13} aria-hidden="true" /> Alerts tab.</li>
                    <li><strong>SLOs</strong> (promises like "jobs start within 30 s, 99% of the time"): open a connection, then the <Target size={13} aria-hidden="true" /> SLOs tab.</li>
                </ul>
                <Link to="/connections" className="btn btn-secondary btn-small mt-3" style={{ display: 'inline-flex', textDecoration: 'none' }}>
                    Go to connections
                </Link>
            </div>

            {isAdmin && <AgentKeysSettings />}
            {isAdmin && <PrometheusSettings />}
        </div>
    );
}
