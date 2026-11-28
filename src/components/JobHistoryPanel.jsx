import { useState, useEffect, useCallback } from 'react';
import { BarChart3, RefreshCw, Trash2 } from 'lucide-react';
import { api } from '../utils/api';
import { usePermissions } from '../utils/permissions';
import { useToast } from './Toast';
import { useConfirm } from './ConfirmDialog';
import { formatDuration } from '../utils/board';
import { rangeOptions, fieldLabel, runTimeText, historyNotes, STATUS_WORDS, DAY_CHOICES } from '../utils/jobHistory';

const selectStyle = { width: 'auto', padding: '0.4rem 0.6rem', fontSize: '0.875rem' };
const num = (n) => (n || 0).toLocaleString();
const when = (ms) => (ms ? new Date(ms).toLocaleString(undefined, {
    month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
}) : '-');

// Jobs counted by a field of their data ("which tenant sent how many"), from
// the job history the dashboard saves in its own database. Off until an admin
// turns it on for the queue.
export default function JobHistoryPanel({ connectionId, queueName, profileKey = 0 }) {
    const { isAdmin } = usePermissions();
    const toast = useToast();
    const { confirm } = useConfirm();
    const [data, setData] = useState(null);
    const [error, setError] = useState(null);
    const [loading, setLoading] = useState(false);
    const [field, setField] = useState('');
    const [hours, setHours] = useState(24);
    const [days, setDays] = useState(7);
    const [busy, setBusy] = useState(false);
    const [open, setOpen] = useState(null); // { value, jobs | null }

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const result = await api.getJobHistory(connectionId, queueName, { field, hours });
            setData(result);
            setError(null);
            if (result.historyDays > 0) setDays(result.historyDays);
        } catch (err) {
            setError(err.message);
        } finally {
            setLoading(false);
        }
    }, [connectionId, queueName, field, hours]);

    useEffect(() => { load(); }, [load, profileKey]);
    useEffect(() => { setOpen(null); }, [field, hours, connectionId, queueName]);

    const setHistoryDays = async (next) => {
        setBusy(true);
        try {
            await api.patchQueueProfile(connectionId, queueName, { historyDays: next });
            toast.success(next > 0 ? `Job history is on, kept for ${next} ${next === 1 ? 'day' : 'days'}` : 'Job history is off');
            await load();
        } catch (err) {
            toast.error(err.message);
        } finally {
            setBusy(false);
        }
    };

    const clear = async () => {
        const ok = await confirm({
            title: 'Delete the saved history?',
            message: `This deletes the ${num(data.status.savedJobs)} saved job records of "${queueName}" from the dashboard. Nothing in Redis changes. It cannot be undone.`,
            confirmText: 'Delete records',
            type: 'danger',
        });
        if (!ok) return;
        setBusy(true);
        try {
            const result = await api.clearJobHistory(connectionId, queueName);
            toast.success(`Deleted ${num(result.removed)} saved job records`);
            await load();
        } catch (err) {
            toast.error(err.message);
        } finally {
            setBusy(false);
        }
    };

    const toggle = async (value) => {
        if (open && open.value === value) { setOpen(null); return; }
        setOpen({ value, jobs: null });
        try {
            const jobs = await api.getJobHistoryJobs(connectionId, queueName, { field: data.breakdown.field, value, hours });
            setOpen({ value, jobs });
        } catch (err) {
            setOpen({ value, jobs: [], error: err.message });
        }
    };

    const header = (
        <div className="flex justify-between items-center mb-2" style={{ flexWrap: 'wrap', gap: '0.5rem' }}>
            <h4 style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <BarChart3 size={18} aria-hidden="true" /> Jobs by field
            </h4>
        </div>
    );

    if (error && !data) {
        return <div className="card mb-4">{header}<div className="alert alert-error">Could not load the job history: {error}</div></div>;
    }
    if (!data) {
        return <div className="card mb-4">{header}<div className="spinner"></div></div>;
    }

    const on = data.historyDays > 0;
    const { breakdown, status } = data;
    const total = breakdown.totals.total;
    const label = fieldLabel(breakdown.field);

    if (!on) {
        return (
            <div className="card mb-4">
                {header}
                <p className="text-sm" style={{ color: 'var(--text-secondary)', maxWidth: '62rem' }}>
                    Job history is off for this queue. When it is on, the dashboard keeps a small record of each job
                    in its own database: the id, the name, the fields picked as columns above, the times and the
                    result. The record stays after Redis removes the job, so you can count jobs by a field, for
                    example how many each tenant sent today.
                </p>
                {status.savedJobs > 0 && (
                    <p className="text-sm mt-2" style={{ color: 'var(--text-tertiary)' }}>
                        {num(status.savedJobs)} job records from before are still saved.
                        {isAdmin && <button type="button" className="btn btn-secondary btn-small" style={{ marginLeft: '0.5rem' }} onClick={clear} disabled={busy}>Delete them</button>}
                    </p>
                )}
                {isAdmin ? (
                    <div className="flex items-center gap-2 mt-3" style={{ flexWrap: 'wrap' }}>
                        <label htmlFor="history-days" className="text-sm">Keep records for</label>
                        <select id="history-days" className="form-input" style={selectStyle} value={days} onChange={(e) => setDays(Number(e.target.value))}>
                            {DAY_CHOICES.map((d) => <option key={d} value={d}>{d} {d === 1 ? 'day' : 'days'}</option>)}
                        </select>
                        <button type="button" className="btn btn-primary btn-small" onClick={() => setHistoryDays(days)} disabled={busy}>
                            {busy ? 'Turning on...' : 'Turn on job history'}
                        </button>
                    </div>
                ) : (
                    <p className="text-sm mt-2" style={{ color: 'var(--text-tertiary)' }}>Only an admin can turn it on.</p>
                )}
            </div>
        );
    }

    const notes = historyNotes({ status, totals: breakdown.totals, truncated: breakdown.truncated, fields: data.fields });

    return (
        <div className="card mb-4">
            <div className="flex justify-between items-center mb-3" style={{ flexWrap: 'wrap', gap: '0.75rem' }}>
                <h4 style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <BarChart3 size={18} aria-hidden="true" /> Jobs by field
                </h4>
                <div className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
                    <label htmlFor="history-field" className="text-sm">Count by</label>
                    <select id="history-field" className="form-input" style={selectStyle} value={breakdown.field} onChange={(e) => setField(e.target.value)}>
                        {data.fields.map((f) => <option key={f} value={f}>{fieldLabel(f)}</option>)}
                    </select>
                    <label htmlFor="history-range" className="text-sm">in the</label>
                    <select id="history-range" className="form-input" style={selectStyle} value={hours} onChange={(e) => setHours(Number(e.target.value))}>
                        {rangeOptions(data.historyDays).map((o) => <option key={o.hours} value={o.hours}>{o.label}</option>)}
                    </select>
                    <button type="button" className="btn btn-secondary btn-small" onClick={load} disabled={loading} title="Refresh" aria-label="Refresh">
                        <RefreshCw size={15} style={{ animation: loading ? 'spin 1s linear infinite' : 'none' }} />
                    </button>
                </div>
            </div>

            <p style={{ fontSize: '1.05rem', marginBottom: '0.75rem' }}>{data.summary}</p>

            {total > 0 && (
                <div className="table-container">
                    <table>
                        <thead>
                            <tr>
                                <th>{label}</th>
                                <th className="num">Jobs</th>
                                <th style={{ width: '22%' }}>Share</th>
                                <th className="num">Completed</th>
                                <th className="num">Failed</th>
                                <th className="num">Not finished</th>
                                <th className="num">Usual run time</th>
                            </tr>
                        </thead>
                        <tbody>
                            {breakdown.rows.map((row) => {
                                const share = total ? (row.total / total) * 100 : 0;
                                const isOpen = open && open.value === row.value;
                                return [
                                    <tr key={`v-${row.value}`} onClick={() => toggle(row.value)} style={{ cursor: 'pointer' }} aria-expanded={Boolean(isOpen)}>
                                        <td>
                                            {row.value === null
                                                ? <span style={{ color: 'var(--text-tertiary)' }}>(no value)</span>
                                                : <span className="badge badge-info" style={{ fontSize: '0.8125rem' }}>{row.value}</span>}
                                        </td>
                                        <td className="num">{num(row.total)}</td>
                                        <td>
                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                                <div style={{ flex: 1, height: '0.5rem', background: 'var(--bg-tertiary)', borderRadius: 'var(--radius-sm)' }}>
                                                    <div style={{ width: `${Math.max(share, 1)}%`, height: '100%', background: 'var(--accent-primary)', borderRadius: 'var(--radius-sm)' }} />
                                                </div>
                                                <span className="text-sm" style={{ minWidth: '2.6rem', textAlign: 'right' }}>{Math.round(share)}%</span>
                                            </div>
                                        </td>
                                        <td className="num">{num(row.completed)}</td>
                                        <td className="num" style={{ color: row.failed > 0 ? 'var(--tone-bad)' : undefined }}>{num(row.failed)}</td>
                                        <td className="num">{num(row.open)}</td>
                                        <td className="num">{runTimeText(row.avgRunMs)}</td>
                                    </tr>,
                                    isOpen && (
                                        <tr key={`j-${row.value}`}>
                                            <td colSpan={7} style={{ background: 'var(--bg-secondary)' }}>
                                                {open.error && <div className="alert alert-error">{open.error}</div>}
                                                {open.jobs === null && <div className="spinner"></div>}
                                                {open.jobs && open.jobs.length > 0 && (
                                                    <>
                                                        <p className="text-sm mb-2" style={{ color: 'var(--text-tertiary)' }}>
                                                            The newest {open.jobs.length} saved jobs{row.value === null ? ' with no value' : ` for ${row.value}`}.
                                                        </p>
                                                        <table>
                                                            <thead>
                                                                <tr><th>ID</th><th>Name</th><th>Result</th><th>Added</th><th className="num">Run time</th><th>Error</th></tr>
                                                            </thead>
                                                            <tbody>
                                                                {open.jobs.map((job) => (
                                                                    <tr key={job.jobId}>
                                                                        <td><code>{job.jobId}</code></td>
                                                                        <td>{job.name || '-'}</td>
                                                                        <td style={{ color: job.status === 'failed' ? 'var(--tone-bad)' : undefined }}>{STATUS_WORDS[job.status] || job.status}</td>
                                                                        <td>{when(job.addedAt || job.seenAt)}</td>
                                                                        <td className="num">{job.startedAt && job.finishedAt ? runTimeText(job.finishedAt - job.startedAt) : '-'}</td>
                                                                        <td>{job.reason || '-'}</td>
                                                                    </tr>
                                                                ))}
                                                            </tbody>
                                                        </table>
                                                    </>
                                                )}
                                            </td>
                                        </tr>
                                    ),
                                ];
                            })}
                        </tbody>
                    </table>
                </div>
            )}

            {notes.map((note) => (
                <p key={note} className="text-sm mt-2" style={{ color: 'var(--text-tertiary)' }}>{note}</p>
            ))}

            <div className="flex items-center gap-2 mt-3 text-sm" style={{ flexWrap: 'wrap', color: 'var(--text-tertiary)' }}>
                <span>
                    {num(status.savedJobs)} saved job records
                    {status.oldestAt ? `, the oldest from ${when(status.oldestAt)}` : ''}. Kept for {data.historyDays} {data.historyDays === 1 ? 'day' : 'days'}.
                    {status.updatedAt ? ` Last read ${formatDuration(Date.now() - status.updatedAt) || '0s'} ago.` : ' Not read yet.'}
                </span>
                {isAdmin && (
                    <>
                        <select aria-label="Days to keep job records" className="form-input" style={selectStyle} value={data.historyDays}
                            onChange={(e) => setHistoryDays(Number(e.target.value))} disabled={busy}>
                            {[...new Set([...DAY_CHOICES, data.historyDays])].sort((a, b) => a - b).map((d) => (
                                <option key={d} value={d}>Keep {d} {d === 1 ? 'day' : 'days'}</option>
                            ))}
                        </select>
                        <button type="button" className="btn btn-secondary btn-small" onClick={() => setHistoryDays(0)} disabled={busy}>Turn off</button>
                        <button type="button" className="btn btn-danger btn-small" onClick={clear} disabled={busy || status.savedJobs === 0}
                            style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                            <Trash2 size={14} /> Delete records
                        </button>
                    </>
                )}
            </div>
        </div>
    );
}
