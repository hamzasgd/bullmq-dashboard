import { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { ShieldCheck, Check, X, RefreshCw, Bot, AlertTriangle } from 'lucide-react';
import { api } from '../utils/api';
import { useConfirm } from './ConfirmDialog';
import { useToast } from './Toast';
import { usePermissions } from '../utils/permissions';
import { formatTimestamp, formatRelativeTime } from '../utils/dateUtils';
import { retryBadge } from '../utils/retryAdvice';
import { STATUS_LABEL, statusBadge, previewFacts, approvalWarning, resultText } from '../utils/approvals';

// Actions AI agents asked for. An agent cannot change anything itself: its
// request waits here until an operator or admin approves or rejects it.
export default function ApprovalsPage() {
    const [requests, setRequests] = useState(null);
    const [busy, setBusy] = useState(null);
    const { confirm } = useConfirm();
    const toast = useToast();
    const { canOperate } = usePermissions();

    const load = useCallback(() => api.getAgentRequests().then(setRequests).catch((err) => toast.error(err.message)), [toast]);
    useEffect(() => {
        load();
        const timer = setInterval(load, 15000);
        return () => clearInterval(timer);
    }, [load]);

    const decide = async (r, approve) => {
        if (approve) {
            const warning = approvalWarning(r);
            const ok = await confirm({
                title: r.summary,
                message: `${warning ? `${warning}\n\n` : ''}The dashboard will do this now, on ${r.connectionName || `connection ${r.connectionId}`}. It was asked for by the agent "${r.agent}".`,
                confirmText: r.destructive ? 'Delete them' : 'Approve and run',
                type: r.destructive || warning ? 'danger' : 'info',
            });
            if (!ok) return;
        }
        setBusy(r.id);
        try {
            const done = approve ? await api.approveAgentRequest(r.id) : await api.rejectAgentRequest(r.id);
            if (!approve) toast.success('Rejected. Nothing was changed.');
            else if (done.status === 'executed') toast.success(resultText(done));
            else toast.error(resultText(done));
        } catch (err) {
            toast.error(err.message);
        } finally {
            setBusy(null);
            load();
            window.dispatchEvent(new Event('agent-requests-changed'));
        }
    };

    const pending = (requests || []).filter((r) => r.status === 'pending');
    const decided = (requests || []).filter((r) => r.status !== 'pending');

    return (
        <div>
            <div className="flex justify-between items-center" style={{ marginBottom: '0.5rem', flexWrap: 'wrap', gap: '0.5rem' }}>
                <h1 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: '0.5rem' }}><ShieldCheck size={24} /> Approvals</h1>
                <button type="button" className="btn btn-secondary btn-small" onClick={load}><RefreshCw size={14} /> Refresh</button>
            </div>
            <p className="text-sm mb-4" style={{ color: 'var(--text-tertiary)', maxWidth: '70ch' }}>
                AI agents cannot change your queues. When one wants a retry, a delete, a pause or a resume, it asks here and waits.
                Nothing happens until you approve, and the dashboard then runs exactly what is shown. A request nobody decides expires after 24 hours.
            </p>

            {!requests ? (
                <p className="text-sm" style={{ color: 'var(--text-tertiary)' }}>Loading…</p>
            ) : pending.length === 0 ? (
                <div className="card mb-4">
                    <p style={{ margin: 0 }}>Nothing is waiting for you.</p>
                    <p className="text-sm" style={{ color: 'var(--text-tertiary)', margin: '0.35rem 0 0' }}>
                        Agents can only ask if their key allows it. Keys are managed in <Link to="/settings">Settings → AI agents</Link>.
                    </p>
                </div>
            ) : pending.map((r) => {
                const warning = approvalWarning(r);
                const mayDecide = canOperate(r.connectionId);
                return (
                    <div key={r.id} className="card mb-3">
                        <div className="flex justify-between" style={{ gap: '1rem', flexWrap: 'wrap', alignItems: 'flex-start' }}>
                            <div style={{ minWidth: 0 }}>
                                <h3 style={{ margin: 0 }}>{r.summary}</h3>
                                <p className="text-xs" style={{ color: 'var(--text-tertiary)', margin: '0.3rem 0 0' }}>
                                    {r.connectionName || `connection ${r.connectionId}`}
                                    {' · '}asked {formatRelativeTime(r.createdAt)} by <Bot size={12} style={{ verticalAlign: '-2px' }} /> {r.agent}
                                    {' · '}expires {formatTimestamp(r.expiresAt)}
                                </p>
                            </div>
                            {mayDecide ? (
                                <div className="flex gap-2">
                                    <button type="button" className="btn btn-secondary btn-small" disabled={busy !== null} onClick={() => decide(r, false)}><X size={14} /> Reject</button>
                                    <button type="button" className={`btn btn-small ${r.destructive ? 'btn-danger' : 'btn-primary'}`} disabled={busy !== null} onClick={() => decide(r, true)}>
                                        <Check size={14} /> {busy === r.id ? 'Working…' : 'Approve'}
                                    </button>
                                </div>
                            ) : (
                                <span className="text-xs" style={{ color: 'var(--text-tertiary)' }}>View only: deciding needs the operator role on a writable connection</span>
                            )}
                        </div>

                        {warning && (
                            <div className="alert alert-warning" style={{ marginTop: '0.75rem', display: 'flex', gap: '0.5rem', alignItems: 'flex-start' }}>
                                <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} /> <span>{warning}</span>
                            </div>
                        )}

                        <div style={{ marginTop: '0.75rem' }}>
                            <div className="text-xs" style={{ color: 'var(--text-tertiary)', marginBottom: '0.25rem' }}>What the dashboard found</div>
                            {previewFacts(r).length === 0
                                ? <p className="text-sm" style={{ margin: 0 }}>This acts on the whole queue <code>{r.queue}</code>, not on single jobs.</p>
                                : <ul className="text-sm" style={{ margin: 0, paddingLeft: '1.1rem' }}>{previewFacts(r).map((f) => <li key={f}>{f}</li>)}</ul>}
                            {r.preview?.causes?.length > 0 && (
                                <div style={{ marginTop: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
                                    {r.preview.causes.map((c) => {
                                        const advice = retryBadge(c.retry);
                                        return (
                                            <div key={c.cause} className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
                                                <span className="badge badge-error" style={{ flexShrink: 0 }}>{c.count}</span>
                                                <code style={{ fontSize: '0.8125rem', wordBreak: 'break-word' }}>{c.cause}</code>
                                                {advice && r.action === 'retry_jobs' && <span className={advice.className} title={c.retry.text}>{advice.label}</span>}
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </div>

                        <div style={{ marginTop: '0.75rem' }}>
                            <div className="text-xs" style={{ color: 'var(--text-tertiary)', marginBottom: '0.25rem' }}>
                                The agent&apos;s reason (its own words, not checked by the dashboard)
                            </div>
                            <blockquote className="text-sm" style={{ margin: 0, paddingLeft: '0.75rem', borderLeft: '2px solid var(--border-color)', color: 'var(--text-secondary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                                {r.reason}
                            </blockquote>
                        </div>
                    </div>
                );
            })}

            {decided.length > 0 && (
                <div className="card">
                    <h3 style={{ marginBottom: '0.75rem' }}>Recent decisions</h3>
                    <div className="table-container">
                        <table className="data-table">
                            <thead><tr><th>Request</th><th>Agent</th><th>Status</th><th>Decided by</th><th>When</th><th>Outcome</th></tr></thead>
                            <tbody>
                                {decided.map((r) => (
                                    <tr key={r.id}>
                                        <td>{r.summary}<div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>{r.connectionName || `connection ${r.connectionId}`}</div></td>
                                        <td>{r.agent}</td>
                                        <td><span className={statusBadge(r.status)}>{STATUS_LABEL[r.status] || r.status}</span></td>
                                        <td>{r.decidedBy || '—'}</td>
                                        <td>{r.decidedAt ? formatTimestamp(r.decidedAt) : formatTimestamp(r.expiresAt)}</td>
                                        <td>{resultText(r)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}
        </div>
    );
}
