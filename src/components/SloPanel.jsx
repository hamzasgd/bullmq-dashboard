import { useState, useEffect, useCallback } from 'react';
import { Plus, Pencil, Trash2, Send, RefreshCw, CheckCircle2, AlertTriangle, XCircle, CircleDashed, Target } from 'lucide-react';
import { api } from '../utils/api';
import { useConfirm } from './ConfirmDialog';
import { useToast } from './Toast';
import { usePermissions } from '../utils/permissions';
import { formatRelativeTime, formatTimestamp, formatDuration } from '../utils/dateUtils';

// Service-level objectives per connection: "for this queue, <metric> stays
// under/over X for N% of the last H hours". Evaluated after every sample;
// Slack and/or a webhook hear about it when one gets worse or recovers.

const STATUS = {
    ok: { badge: 'badge-success', Icon: CheckCircle2, label: 'OK' },
    'at-risk': { badge: 'badge-warning', Icon: AlertTriangle, label: 'At risk' },
    breached: { badge: 'badge-error', Icon: XCircle, label: 'Breached' },
    'no-data': { badge: 'badge-primary', Icon: CircleDashed, label: 'No data' },
};

const EMPTY = { name: '', queueName: '*', metric: 'wait_p95_ms', threshold: '', objective: '99', windowHours: '24', notifySlack: true, webhookUrl: '', enabled: true };
const muted = { color: 'var(--text-tertiary)' };
const cell = { padding: '0.4rem 0.5rem', borderBottom: '1px solid var(--border-color)', textAlign: 'left', verticalAlign: 'top' };

function StatusBadge({ status }) {
    const s = STATUS[status] || STATUS['no-data'];
    return <span className={`badge ${s.badge}`}><s.Icon size={12} /> {s.label}</span>;
}

function formatValue(metric, value) {
    if (value === null || value === undefined) return '—';
    if (metric.endsWith('_ms')) return formatDuration(value);
    if (metric === 'failure_rate_pct') return `${value}%`;
    return String(value);
}

// Error budget meter: how much of the allowed misses are used. Numbers are
// always printed next to it, so it never relies on colour.
function BudgetBar({ used }) {
    if (used === null || used === undefined) return <span style={muted}>—</span>;
    const pct = Math.min(100, used * 100);
    const color = used >= 1 ? 'var(--accent-error)' : used >= 0.75 ? 'var(--accent-warning)' : 'var(--accent-success)';
    return (
        <div style={{ minWidth: '120px' }}>
            <div style={{ height: 6, background: 'var(--track)', borderRadius: 3 }}>
                <div style={{ width: `${pct}%`, height: '100%', background: color, borderRadius: 3 }} />
            </div>
            <div className="text-xs mt-1">{Math.round(used * 100)}% used</div>
        </div>
    );
}

function RuleForm({ initial, metrics, queues, onCancel, onSave }) {
    const [form, setForm] = useState(initial);
    const set = (k) => (e) => setForm({ ...form, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
    const def = metrics[form.metric];
    const budgetMinutes = form.objective && form.windowHours
        ? Math.round(((100 - Number(form.objective)) / 100) * Number(form.windowHours) * 60)
        : null;

    const submit = (e) => {
        e.preventDefault();
        onSave({
            ...form,
            threshold: Number(form.threshold),
            objective: Number(form.objective),
            windowHours: Number(form.windowHours),
            webhookUrl: form.webhookUrl.trim() || null,
        });
    };

    return (
        <form onSubmit={submit} className="card mb-4" style={{ background: 'var(--bg-tertiary)' }}>
            <div className="grid grid-2 gap-3">
                <label className="form-group">
                    <span className="form-label">Name</span>
                    <input className="form-input" value={form.name} onChange={set('name')} placeholder="Emails go out within 30s" required maxLength={100} />
                </label>
                <label className="form-group">
                    <span className="form-label">Queue (a name, "*" for every queue, or a pattern like emails-shard-*)</span>
                    <input className="form-input" value={form.queueName} onChange={set('queueName')} list="slo-queues" required />
                    <datalist id="slo-queues">
                        <option value="*" />
                        {queues.map((q) => <option key={q} value={q} />)}
                    </datalist>
                </label>
                <label className="form-group">
                    <span className="form-label">Metric</span>
                    <select className="form-select" value={form.metric} onChange={set('metric')}>
                        {Object.entries(metrics).map(([k, m]) => <option key={k} value={k}>{m.label}</option>)}
                    </select>
                </label>
                <label className="form-group">
                    <span className="form-label">Good when {def?.better === 'higher' ? 'at least' : 'at most'} ({def?.unit})</span>
                    <input className="form-input" type="number" min="0" step="any" value={form.threshold} onChange={set('threshold')} required />
                </label>
                <label className="form-group">
                    <span className="form-label">Objective (% of samples that must be good)</span>
                    <input className="form-input" type="number" min="50" max="99.99" step="any" value={form.objective} onChange={set('objective')} required />
                </label>
                <label className="form-group">
                    <span className="form-label">Window (hours, up to 168)</span>
                    <input className="form-input" type="number" min="1" max="168" step="1" value={form.windowHours} onChange={set('windowHours')} required />
                </label>
            </div>
            {budgetMinutes !== null && (
                <p className="text-xs mb-3" style={muted}>
                    Error budget: about {budgetMinutes} bad minute(s) per {form.windowHours}h window before the SLO is breached.
                    At-risk at 75% used, or when the last hour burns the budget fast.
                </p>
            )}
            <div className="flex gap-3 mb-3" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
                <label className="text-sm flex gap-1" style={{ alignItems: 'center' }}>
                    <input type="checkbox" checked={form.enabled} onChange={set('enabled')} /> Enabled
                </label>
                <label className="text-sm flex gap-1" style={{ alignItems: 'center' }}>
                    <input type="checkbox" checked={form.notifySlack} onChange={set('notifySlack')} /> Notify the Slack webhook from Alerts
                </label>
                <input className="form-input" type="url" value={form.webhookUrl || ''} onChange={set('webhookUrl')} placeholder="Optional webhook URL (POSTs JSON)" style={{ flex: 1, minWidth: '240px' }} />
            </div>
            <div className="flex gap-2">
                <button type="submit" className="btn btn-primary btn-small">Save SLO</button>
                <button type="button" className="btn btn-secondary btn-small" onClick={onCancel}>Cancel</button>
            </div>
        </form>
    );
}

export default function SloPanel({ connectionId }) {
    const { isAdmin } = usePermissions();
    const [data, setData] = useState(null);
    const [error, setError] = useState(null);
    const [queues, setQueues] = useState([]);
    const [editing, setEditing] = useState(null); // null | 'new' | rule
    const { confirm } = useConfirm();
    const toast = useToast();

    const load = useCallback(async () => {
        setError(null);
        try {
            setData(await api.getSlos(connectionId));
        } catch (err) {
            setError(err.message);
        }
    }, [connectionId]);

    useEffect(() => { load(); }, [load]);
    useEffect(() => {
        api.getQueues(connectionId).then((q) => setQueues(Array.isArray(q) ? q.map((x) => x.name || x) : [])).catch(() => {});
    }, [connectionId]);

    const save = async (rule) => {
        try {
            if (editing === 'new') await api.createSlo(connectionId, rule);
            else await api.updateSlo(connectionId, editing.id, rule);
            toast.success('SLO saved');
            setEditing(null);
            await load();
        } catch (err) {
            toast.error(err.message);
        }
    };

    const remove = async (rule) => {
        const ok = await confirm({ title: 'Delete SLO', message: `Delete "${rule.name}" and its history?`, confirmText: 'Delete', type: 'danger' });
        if (!ok) return;
        try {
            await api.deleteSlo(connectionId, rule.id);
            toast.success('SLO deleted');
            await load();
        } catch (err) {
            toast.error(err.message);
        }
    };

    const test = async (rule) => {
        try {
            await api.testSlo(connectionId, rule.id);
            toast.success('Test notification sent');
        } catch (err) {
            toast.error(err.message);
        }
    };

    if (error) return <div className="alert alert-error">{error}</div>;
    if (!data) return <p className="text-sm" style={muted}>Loading SLOs…</p>;
    const ruleNames = Object.fromEntries(data.rules.map((r) => [r.id, r.name]));

    return (
        <div className="card">
            <div className="flex gap-2 mb-3" style={{ alignItems: 'center' }}>
                <h3 style={{ margin: 0 }}>Service-level objectives</h3>
                <button type="button" className="btn btn-secondary btn-small" style={{ marginLeft: 'auto' }} onClick={load}><RefreshCw size={14} /> Refresh</button>
                {isAdmin && !editing && <button type="button" className="btn btn-primary btn-small" onClick={() => setEditing('new')}><Plus size={14} /> New SLO</button>}
            </div>
            <p className="text-sm mb-3" style={muted}>
                Checked after every sample (once a minute) against the stored history. Only queues with activity are sampled, so an idle queue shows "No data".
            </p>

            {editing && (
                <RuleForm
                    key={editing === 'new' ? 'new' : editing.id}
                    initial={editing === 'new' ? EMPTY : { ...editing, threshold: String(editing.threshold), objective: String(editing.objective), windowHours: String(editing.windowHours), webhookUrl: editing.webhookUrl || '' }}
                    metrics={data.metrics}
                    queues={queues}
                    onCancel={() => setEditing(null)}
                    onSave={save}
                />
            )}

            {data.rules.length === 0 && !editing && (
                <div className="text-center" style={{ padding: '2rem 1rem', border: '1px dashed var(--border-color)', borderRadius: 'var(--radius-md)' }}>
                    <Target size={32} style={{ color: 'var(--accent-primary)', marginBottom: '0.5rem' }} aria-hidden="true" />
                    <h4 style={{ margin: '0 0 0.35rem' }}>No SLOs yet</h4>
                    <p className="text-sm" style={{ ...muted, maxWidth: 520, margin: '0 auto 1rem' }}>
                        An SLO is a promise about a queue, such as "jobs start within 30 seconds, 99% of the time over 24 hours".
                        You get a warning when it is at risk and when it is broken, before customers notice.
                    </p>
                    {isAdmin && (
                        <button type="button" className="btn btn-primary btn-small" onClick={() => setEditing('new')}>
                            <Plus size={14} /> Create your first SLO
                        </button>
                    )}
                </div>
            )}

            {data.rules.map((rule) => (
                <div key={rule.id} style={{ border: '1px solid var(--border-color)', borderRadius: '8px', padding: '0.75rem', marginBottom: '0.75rem', opacity: rule.enabled ? 1 : 0.6 }}>
                    <div className="flex gap-2" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
                        <strong>{rule.name}</strong>
                        {!rule.enabled && <span className="badge badge-primary">disabled</span>}
                        <span className="text-xs" style={muted}>{rule.queueName === '*' ? 'every queue' : rule.queueName.includes('*') ? `queues matching ${rule.queueName}` : rule.queueName} · {rule.description}</span>
                        {isAdmin && <div className="flex gap-1" style={{ marginLeft: 'auto' }}>
                            <button type="button" className="btn btn-secondary btn-small" title="Send a test notification" onClick={() => test(rule)}><Send size={14} /></button>
                            <button type="button" className="btn btn-secondary btn-small" title="Edit" onClick={() => setEditing(rule)}><Pencil size={14} /></button>
                            <button type="button" className="btn btn-danger btn-small" title="Delete" onClick={() => remove(rule)}><Trash2 size={14} /></button>
                        </div>}
                    </div>
                    {rule.states.length === 0 ? (
                        <p className="text-xs mt-2" style={muted}>Not evaluated yet.</p>
                    ) : (
                        <table style={{ width: '100%', fontSize: '0.85rem', borderCollapse: 'collapse', marginTop: '0.5rem' }}>
                            <thead><tr>{['Queue', 'Status', 'Attained', 'Error budget', 'Last hour burn', 'Latest value', 'Since'].map((h) => <th key={h} style={cell}>{h}</th>)}</tr></thead>
                            <tbody>
                                {[...rule.states].sort((a, b) => (b.budgetUsed ?? -1) - (a.budgetUsed ?? -1)).map((s) => (
                                    <tr key={s.queueName}>
                                        <td style={cell}>{s.queueName}</td>
                                        <td style={cell}><StatusBadge status={s.status} /></td>
                                        <td style={cell}>{s.attainedPct === null ? '—' : `${s.attainedPct}%`}<div className="text-xs" style={muted}>target {rule.objective}% · {s.samples} samples</div></td>
                                        <td style={cell}><BudgetBar used={s.budgetUsed} /></td>
                                        <td style={cell}>{s.burnRate1h === null ? '—' : `${s.burnRate1h}×`}</td>
                                        <td style={cell}>{formatValue(rule.metric, s.currentValue)}</td>
                                        <td style={cell} title={formatTimestamp(s.since)}>{formatRelativeTime(s.since)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    )}
                </div>
            ))}

            {data.events.length > 0 && (
                <>
                    <h4 className="text-sm mt-4 mb-2">Recent changes</h4>
                    <table style={{ width: '100%', fontSize: '0.85rem', borderCollapse: 'collapse' }}>
                        <thead><tr>{['When', 'SLO', 'Queue', 'Change', 'Notified'].map((h) => <th key={h} style={cell}>{h}</th>)}</tr></thead>
                        <tbody>
                            {data.events.map((e) => (
                                <tr key={e.id}>
                                    <td style={cell}>{formatTimestamp(e.at)}</td>
                                    <td style={cell}>{ruleNames[e.ruleId] || e.ruleId}</td>
                                    <td style={cell}>{e.queueName}</td>
                                    <td style={cell}>{e.from ? <><StatusBadge status={e.from} /> → </> : null}<StatusBadge status={e.to} /></td>
                                    <td style={cell}>
                                        {e.notified > 0 && (e.notifyError ? `${e.notified} channel(s), some failed` : 'yes')}
                                        {!e.notified && e.notifyError && <span title={e.notifyError} style={{ color: e.notifyError.startsWith('no ') ? 'var(--text-tertiary)' : 'var(--tone-bad)' }}>{e.notifyError.startsWith('no ') ? 'no channel' : 'failed'}</span>}
                                        {!e.notified && !e.notifyError && '—'}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </>
            )}
        </div>
    );
}
