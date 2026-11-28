import { useState, useEffect } from 'react';
import { Activity, Copy, KeyRound, PowerOff } from 'lucide-react';
import { api } from '../utils/api';
import { useConfirm } from './ConfirmDialog';
import { useToast } from './Toast';
import { formatTimestamp } from '../utils/dateUtils';
import { BASE } from '../utils/base';

// Turns the /metrics scrape endpoint on (by creating a token), rotates or
// disables it, and shows a ready-to-paste Prometheus scrape config.
export default function PrometheusSettings() {
    const [status, setStatus] = useState(null);
    const [token, setToken] = useState(null);
    const { confirm } = useConfirm();
    const toast = useToast();
    // Where /metrics lives: the dashboard's own URL, which may include a mount path.
    const origin = `${window.location.origin}${BASE}`;

    useEffect(() => {
        api.getMetricsEndpoint().then(setStatus).catch((err) => toast.error(err.message));
    }, [toast]);

    const rotate = async () => {
        if (status?.enabled) {
            const ok = await confirm({
                title: 'Rotate token',
                message: 'The current token stops working immediately. Update your Prometheus config with the new one.',
                confirmText: 'Rotate',
            });
            if (!ok) return;
        }
        try {
            const result = await api.rotateMetricsToken();
            setToken(result.token);
            setStatus(result);
        } catch (err) {
            toast.error(err.message);
        }
    };

    const disable = async () => {
        const ok = await confirm({ title: 'Disable /metrics', message: 'Scrapes will get 404 until a new token is created.', confirmText: 'Disable', type: 'danger' });
        if (!ok) return;
        try {
            setStatus(await api.disableMetricsToken());
            setToken(null);
            toast.success('Metrics endpoint disabled');
        } catch (err) {
            toast.error(err.message);
        }
    };

    const copy = (text, label) => {
        navigator.clipboard.writeText(text);
        toast.success(`${label} copied`);
    };

    const url = new URL(window.location.origin);
    const scrapeConfig = `scrape_configs:
  - job_name: bullmq-dashboard
    scrape_interval: 60s
    scheme: ${url.protocol.replace(':', '')}
    metrics_path: ${BASE}/metrics
    authorization:
      type: Bearer
      credentials: ${token || '<your token>'}
    static_configs:
      - targets: ['${url.host}']`;

    return (
        <div className="card mb-4">
            <h3 style={{ marginBottom: '1rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <Activity size={20} /> Prometheus metrics
            </h3>
            <p className="text-sm mb-3" style={{ color: 'var(--text-tertiary)' }}>
                <code>{origin}/metrics</code> serves queue counts, throughput, p95 timings, workers and SLO status for every connection
                in Prometheus format. Values come from the once-a-minute samples, so scraping never adds load on Redis.
            </p>
            {!status ? (
                <p className="text-sm" style={{ color: 'var(--text-tertiary)' }}>Loading…</p>
            ) : (
                <>
                    <p className="text-sm mb-3">
                        Status: {status.enabled
                            ? <span className="badge badge-success">enabled</span>
                            : <span className="badge badge-primary">disabled</span>}
                        {status.source === 'env' && <span style={{ color: 'var(--text-tertiary)' }}> · token set by METRICS_TOKEN in the environment</span>}
                        {status.source === 'settings' && status.createdAt && <span style={{ color: 'var(--text-tertiary)' }}> · token created {formatTimestamp(status.createdAt)}</span>}
                    </p>
                    {status.source !== 'env' && (
                        <div className="flex gap-2 mb-3">
                            <button type="button" className="btn btn-primary btn-small" onClick={rotate}>
                                <KeyRound size={14} /> {status.enabled ? 'Rotate token' : 'Enable and create token'}
                            </button>
                            {status.enabled && (
                                <button type="button" className="btn btn-secondary btn-small" onClick={disable}><PowerOff size={14} /> Disable</button>
                            )}
                        </div>
                    )}
                    {token && (
                        <div className="alert alert-info mb-3">
                            <div className="text-sm mb-2">Copy this token now; it is stored only as a hash and will not be shown again.</div>
                            <div className="flex gap-2" style={{ alignItems: 'center' }}>
                                <code style={{ wordBreak: 'break-all' }}>{token}</code>
                                <button type="button" className="btn btn-secondary btn-small" onClick={() => copy(token, 'Token')}><Copy size={14} /></button>
                            </div>
                        </div>
                    )}
                    {status.enabled && (
                        <>
                            <div className="flex gap-2 mb-1" style={{ alignItems: 'center' }}>
                                <span className="text-xs" style={{ color: 'var(--text-tertiary)' }}>prometheus.yml</span>
                                <button type="button" className="btn btn-secondary btn-small" onClick={() => copy(scrapeConfig, 'Scrape config')}><Copy size={14} /> Copy</button>
                            </div>
                            <pre style={{ background: 'var(--bg-tertiary)', padding: '0.6rem', borderRadius: '6px', fontSize: '0.8125rem', overflow: 'auto' }}>{scrapeConfig}</pre>
                            <p className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                                Check from a shell: <code>curl -H "Authorization: Bearer $TOKEN" {origin}/metrics</code>
                            </p>
                        </>
                    )}
                </>
            )}
        </div>
    );
}
