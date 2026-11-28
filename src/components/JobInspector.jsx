import { useState, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
    X, Copy, RotateCw, ArrowUp, Trash2, RefreshCw, Clock, CopyPlus, Pencil, Save, GitBranch, ChevronUp,
} from 'lucide-react';
import { api } from '../utils/api';
import { useConfirm } from './ConfirmDialog';
import { useToast } from './Toast';
import { formatTimestamp, formatDuration } from '../utils/dateUtils';
import { retryBadge, retryConfirm } from '../utils/retryAdvice';
import { usePermissions } from '../utils/permissions';

// Debug view for one job: overview, timeline (events stream), attempts with
// their errors, job.log() lines, flow parent/children, and the data. Flow
// links open the linked job in place, so a whole tree can be walked here.

const STATE_BADGE = {
    completed: 'badge-success',
    failed: 'badge-error',
    active: 'badge-info',
    running: 'badge-info',
    delayed: 'badge-warning',
    waiting: 'badge-primary',
    pending: 'badge-primary',
    prioritized: 'badge-primary',
    'waiting-children': 'badge-warning',
    retried: 'badge-warning',
    stalled: 'badge-error',
    ignored: 'badge-warning',
    unknown: 'badge-primary',
};

const EVENT_BADGE = {
    added: 'badge-primary',
    waiting: 'badge-primary',
    delayed: 'badge-warning',
    active: 'badge-info',
    progress: 'badge-info',
    completed: 'badge-success',
    failed: 'badge-error',
    'retries-exhausted': 'badge-error',
    stalled: 'badge-error',
    removed: 'badge-error',
};

const muted = { color: 'var(--text-tertiary)' };
const preStyle = {
    maxHeight: '320px', overflow: 'auto', background: 'var(--bg-tertiary)', padding: '0.5rem',
    borderRadius: '6px', fontSize: '0.8125rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0,
};
const rowStyle = {
    border: '1px solid var(--border-color)', borderRadius: '8px', padding: '0.6rem 0.75rem',
    background: 'var(--bg-tertiary)', marginBottom: '0.5rem',
};

const pretty = (value) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2));

// What a timeline event's extra fields say, in words.
function describeEvent(item) {
    const f = item.fields || {};
    switch (item.event) {
        case 'added': return f.name ? `as "${f.name}"` : '';
        case 'waiting': return f.prev === 'active' ? 'retrying after a failed attempt' : f.prev ? `from ${f.prev}` : '';
        case 'delayed': return f.delay ? `until ${formatTimestamp(Number(f.delay))}` : '';
        case 'progress': return f.data ? `progress ${f.data}` : '';
        case 'failed': return f.failedReason || '';
        case 'completed': return f.returnvalue && f.returnvalue !== 'null' ? `returned ${f.returnvalue.slice(0, 200)}` : '';
        case 'retries-exhausted': return f.attemptsMade ? `after ${f.attemptsMade} attempts` : '';
        case 'stalled': return 'lock expired while active; moved back to wait';
        default: return Object.entries(f).map(([k, v]) => `${k}: ${v}`).join(', ');
    }
}

function Field({ label, children }) {
    return (
        <div>
            <div className="text-xs" style={muted}>{label}</div>
            <div className="text-sm" style={{ wordBreak: 'break-word' }}>{children}</div>
        </div>
    );
}

function JobLink({ item, onOpen, children }) {
    if (!item.sameConnection || !item.exists) {
        return <span title={item.sameConnection ? 'Job no longer exists' : `Different key prefix (${item.prefix})`}>{children}</span>;
    }
    return (
        <button type="button" className="btn btn-secondary btn-small" onClick={() => onOpen(item.queueName, item.id)}>
            {children}
        </button>
    );
}

export default function JobInspector({ connectionId, queueName: initialQueue, jobId: initialJobId, onClose, onChanged }) {
    const { canOperate } = usePermissions();
    const writable = canOperate(connectionId);
    const [target, setTarget] = useState({ queueName: initialQueue, jobId: initialJobId });
    const [history, setHistory] = useState([]);
    const [tab, setTab] = useState('overview');
    const [detail, setDetail] = useState(null);
    const [error, setError] = useState(null);
    const [loading, setLoading] = useState(true);
    const [logs, setLogs] = useState(null);
    const [flow, setFlow] = useState(null);
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState('');
    const [delayMinutes, setDelayMinutes] = useState('');
    const [busy, setBusy] = useState(false);
    const [removeChildren, setRemoveChildren] = useState(true);
    const { confirm } = useConfirm();
    const toast = useToast();
    const { queueName, jobId } = target;

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const [inspected, flowInfo] = await Promise.all([
                api.inspectJob(connectionId, queueName, jobId),
                api.getJobFlow(connectionId, queueName, jobId).catch(() => null),
            ]);
            setDetail(inspected);
            setFlow(flowInfo);
        } catch (err) {
            setError(err.message);
            setDetail(null);
        } finally {
            setLoading(false);
        }
    }, [connectionId, queueName, jobId]);

    const loadLogs = useCallback(async (older = false) => {
        try {
            if (!older) {
                setLogs(await api.getJobLogs(connectionId, queueName, jobId, { limit: 200, tail: true }));
                return;
            }
            const start = Math.max(0, logs.start - 200);
            const page = await api.getJobLogs(connectionId, queueName, jobId, { start, limit: logs.start - start });
            setLogs({ ...page, logs: [...page.logs, ...logs.logs], start });
        } catch (err) {
            toast.error(err.message);
        }
    }, [connectionId, queueName, jobId, logs, toast]);

    useEffect(() => {
        setLogs(null);
        setEditing(false);
        load();
    }, [load]);

    useEffect(() => {
        if (tab === 'logs' && logs === null && detail) loadLogs();
    }, [tab, logs, detail, loadLogs]);

    useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') onClose(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onClose]);

    const openJob = (nextQueue, nextId) => {
        setHistory((h) => [...h, target]);
        setTarget({ queueName: nextQueue, jobId: nextId });
        setTab('overview');
    };
    const goBack = () => {
        const prev = history[history.length - 1];
        setHistory((h) => h.slice(0, -1));
        setTarget(prev);
    };

    const copy = (value, label) => {
        navigator.clipboard.writeText(pretty(value));
        toast.success(`${label} copied`);
    };

    // Run an action, report it, refresh this view and the caller's list.
    const act = async (fn, success, { closeAfter = false } = {}) => {
        setBusy(true);
        try {
            const result = await fn();
            toast.success(typeof success === 'function' ? success(result) : success);
            onChanged?.();
            if (closeAfter) onClose();
            else await load();
        } catch (err) {
            toast.error(err.message);
        } finally {
            setBusy(false);
        }
    };

    const job = detail?.job;
    const childCount = flow?.counts?.total || 0;

    const handleRemove = async () => {
        const extra = childCount > 0 && removeChildren ? ` Its ${childCount} child job(s) are removed too.` : '';
        const ok = await confirm({
            title: 'Remove job',
            message: `Remove job ${jobId} from ${queueName}? This cannot be undone.${extra}`,
            confirmText: 'Remove',
            type: 'danger',
        });
        if (ok) await act(() => api.removeJob(connectionId, queueName, jobId, { removeChildren }), 'Job removed', { closeAfter: true });
    };

    const handleDuplicate = async () => {
        const ok = await confirm({
            title: 'Add a copy',
            message: `Add a new job to ${queueName} with the same name, data and options? Workers will process it like any new job.`,
            confirmText: 'Add copy',
        });
        if (ok) await act(() => api.duplicateJob(connectionId, queueName, jobId), (r) => `Copy added as job ${r.id}`);
    };

    const handleReschedule = async () => {
        const minutes = Number(delayMinutes);
        if (!Number.isFinite(minutes) || minutes < 0) {
            toast.error('Enter the delay in minutes');
            return;
        }
        await act(() => api.changeJobDelay(connectionId, queueName, jobId, Math.round(minutes * 60000)),
            minutes === 0 ? 'Job due now' : `Job rescheduled to run in ${minutes} min`);
        setDelayMinutes('');
    };

    const handleSaveData = async () => {
        let parsed;
        try {
            parsed = JSON.parse(draft);
        } catch (err) {
            toast.error(`Not valid JSON: ${err.message}`);
            return;
        }
        const ok = await confirm({
            title: 'Replace job data',
            message: 'The job will run with the new data the next time a worker picks it up.',
            confirmText: 'Save data',
        });
        if (!ok) return;
        await act(() => api.updateJobData(connectionId, queueName, jobId, parsed), 'Job data saved');
        setEditing(false);
    };

    const tabs = [
        ['overview', 'Overview'],
        ['timeline', `Timeline${detail ? ` (${detail.timeline.length})` : ''}`],
        ['attempts', `Attempts${detail ? ` (${detail.attempts.length})` : ''}`],
        ['logs', `Logs${job ? ` (${job.logCount})` : ''}`],
        ...(flow?.isFlow ? [['flow', `Flow (${childCount + flow.ancestors.length})`]] : []),
        ['data', 'Data'],
    ];

    const renderOverview = () => {
        // Queue wait = creation (plus any delay) to the FIRST attempt; processedOn
        // is the latest attempt, which would count retries as waiting.
        const firstStart = detail.attempts[0]?.startedAt ?? (job.attemptsMade <= 1 ? job.processedOn : null);
        const waitMs = firstStart && job.timestamp ? Math.max(0, firstStart - job.timestamp - (job.delay || 0)) : null;
        const runMs = job.processedOn && job.finishedOn ? job.finishedOn - job.processedOn : null;
        // BullMQ keeps failedReason after a later attempt succeeds.
        const staleError = job.failedReason && job.state !== 'failed';
        const parent = flow?.ancestors?.[0];
        return (
            <>
                {job.failedReason && !staleError && (
                    <div className="alert alert-error mb-3" style={{ wordBreak: 'break-word' }}>{job.failedReason}</div>
                )}
                {job.state === 'failed' && detail.known && (
                    <div className="alert alert-info mb-3" style={{ wordBreak: 'break-word' }}>
                        <strong>Your team&apos;s note: {detail.known.title}</strong>
                        {detail.known.actionLabel && <> · {detail.known.actionLabel}</>}
                        {detail.known.explanation && <div style={{ marginTop: '0.3rem', whiteSpace: 'pre-wrap' }}>{detail.known.explanation}</div>}
                        {detail.known.link && <div style={{ marginTop: '0.3rem' }}><a href={detail.known.link} target="_blank" rel="noopener noreferrer">Open the link</a></div>}
                    </div>
                )}
                {job.state === 'failed' && retryBadge(detail.retry) && (
                    <div className={`alert ${detail.retry.verdict === 'unlikely' ? 'alert-warning' : 'alert-info'} mb-3`}>
                        <strong>{retryBadge(detail.retry).label}.</strong> {detail.retry.text}
                    </div>
                )}
                {staleError && (
                    <div className="alert alert-info mb-3 text-sm" style={{ wordBreak: 'break-word' }}>
                        Earlier attempt failed with: {job.failedReason}
                    </div>
                )}
                <div className="grid grid-2 gap-3 mb-3">
                    <Field label="Attempts">
                        {job.attemptsMade} made of {job.maxAttempts} allowed
                        {job.attemptsStarted != null && job.attemptsStarted !== job.attemptsMade && ` (${job.attemptsStarted} started)`}
                    </Field>
                    <Field label="Stalled">{job.stalledCounter ? `${job.stalledCounter} time(s)` : 'never'}</Field>
                    <Field label="Created">{formatTimestamp(job.timestamp)}</Field>
                    {job.dueAt && <Field label="Due">{formatTimestamp(job.dueAt)}</Field>}
                    {job.processedOn && <Field label="Last attempt started">{formatTimestamp(job.processedOn)}</Field>}
                    {job.finishedOn && <Field label="Finished">{formatTimestamp(job.finishedOn)}</Field>}
                    {waitMs !== null && <Field label="Waited before first attempt">{formatDuration(waitMs)}</Field>}
                    {runMs !== null && runMs >= 0 && <Field label="Last attempt ran">{formatDuration(runMs)}</Field>}
                    <Field label="Lock">
                        {job.lock.held ? `held${job.lock.ttlMs ? `, expires in ${formatDuration(job.lock.ttlMs)}` : ''}` : 'not held'}
                        {job.state === 'active' && !job.lock.held && ' (will be detected as stalled)'}
                    </Field>
                    {job.processedBy && <Field label="Processed by">{job.processedBy}</Field>}
                    {job.progress !== 0 && job.progress != null && <Field label="Progress">{pretty(job.progress)}</Field>}
                    {job.priority > 0 && <Field label="Priority">{job.priority}</Field>}
                    {job.repeatJobKey && <Field label="Scheduler">{job.repeatJobKey}</Field>}
                    {job.deduplicationId && <Field label="Deduplication id">{job.deduplicationId}</Field>}
                </div>
                {parent && (
                    <div className="text-sm mb-2">
                        <span style={muted}>Parent: </span>
                        <JobLink item={parent} onOpen={openJob}>{parent.queueName} / {parent.id}{parent.name ? ` (${parent.name})` : ''}</JobLink>
                    </div>
                )}
                {childCount > 0 && (
                    <div className="text-sm mb-2">
                        <span style={muted}>Children: </span>
                        {flow.counts.completed} completed, {flow.counts.pending} pending, {flow.counts.failed} failed
                        {flow.counts.ignored > 0 && `, ${flow.counts.ignored} failed and ignored`}
                        {' '}<button type="button" className="btn btn-secondary btn-small" onClick={() => setTab('flow')}>Show</button>
                    </div>
                )}
            </>
        );
    };

    const renderTimeline = () => {
        const { events } = detail;
        const start = detail.timeline[0]?.at;
        return (
            <>
                {(events.truncated || events.partial || events.streamStart === null) && (
                    <div className="alert alert-info mb-3 text-sm">
                        {events.streamStart === null && 'This queue has no events stream (events disabled or trimmed to nothing). '}
                        {events.truncated && `The events stream only reaches back to ${formatTimestamp(events.streamStart)}; earlier events were trimmed. `}
                        {events.partial && `Stopped after reading ${events.scanned} stream entries; later events may be missing. `}
                        Entries marked "from job" come from the job's own timestamps.
                    </div>
                )}
                {detail.timeline.map((item, i) => (
                    <div key={`${item.at}-${i}`} className="flex gap-3" style={{ alignItems: 'baseline', padding: '0.35rem 0', borderBottom: '1px solid var(--border-color)' }}>
                        <div className="text-xs" style={{ ...muted, minWidth: '150px' }}>
                            {formatTimestamp(item.at)}
                            <div>{i > 0 && start ? `+${formatDuration(item.at - start)}` : 'start'}</div>
                        </div>
                        <span className={`badge ${EVENT_BADGE[item.event] || 'badge-primary'}`}>{item.event}</span>
                        <div className="text-sm" style={{ wordBreak: 'break-word', flex: 1 }}>
                            {describeEvent(item)}
                            {item.source === 'job' && <span className="text-xs" style={muted}> (from job)</span>}
                        </div>
                    </div>
                ))}
            </>
        );
    };

    const renderAttempts = () => (
        <>
            {detail.attemptsSource === 'stacktrace' && detail.attempts.length > 0 && (
                <div className="alert alert-info mb-3 text-sm">
                    No attempt events in the stream; these come from the stored stack traces, so successful attempts are not listed.
                </div>
            )}
            {detail.attempts.length === 0 && <p className="text-sm" style={muted}>This job has not been attempted yet.</p>}
            {detail.attempts.map((a) => (
                <div key={a.number} style={rowStyle}>
                    <div className="flex gap-2" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
                        <strong className="text-sm">#{a.number}</strong>
                        <span className={`badge ${STATE_BADGE[a.outcome] || 'badge-primary'}`}>
                            {a.outcome === 'retried' ? 'failed, retried' : a.outcome}
                        </span>
                        {a.startedAt && <span className="text-xs" style={muted}>{formatTimestamp(a.startedAt)}</span>}
                        {a.durationMs != null && <span className="text-xs" style={muted}>ran {formatDuration(a.durationMs)}</span>}
                        {a.retryAt && <span className="text-xs" style={muted}>next try {formatTimestamp(a.retryAt)}</span>}
                    </div>
                    {a.reason && <div className="text-sm mt-1" style={{ color: 'var(--tone-bad)', wordBreak: 'break-word' }}>{a.reason}</div>}
                    {a.stack && (
                        <details className="mt-1">
                            <summary className="text-xs" style={{ cursor: 'pointer' }}>Stack trace</summary>
                            <pre style={{ ...preStyle, marginTop: '0.4rem' }}>{a.stack}</pre>
                        </details>
                    )}
                </div>
            ))}
        </>
    );

    const renderLogs = () => {
        if (logs === null) return <p className="text-sm" style={muted}>Loading logs…</p>;
        if (logs.count === 0) return <p className="text-sm" style={muted}>No log lines. Workers add them with job.log().</p>;
        return (
            <>
                <div className="flex gap-2 mb-2" style={{ alignItems: 'center' }}>
                    <span className="text-xs" style={muted}>Showing lines {logs.start + 1}–{logs.start + logs.logs.length} of {logs.count}</span>
                    {logs.start > 0 && (
                        <button type="button" className="btn btn-secondary btn-small" onClick={() => loadLogs(true)}>
                            <ChevronUp size={14} /> Older
                        </button>
                    )}
                    <button type="button" className="btn btn-secondary btn-small" onClick={() => loadLogs()}><RefreshCw size={14} /> Latest</button>
                    <button type="button" className="btn btn-secondary btn-small" onClick={() => copy(logs.logs.join('\n'), 'Logs')}><Copy size={14} /> Copy</button>
                </div>
                <pre style={{ ...preStyle, maxHeight: '420px' }}>
                    {logs.logs.map((line, i) => `${String(logs.start + i + 1).padStart(4)}  ${line}`).join('\n')}
                </pre>
            </>
        );
    };

    const renderFlow = () => (
        <>
            {flow.ancestors.length > 0 && (
                <div className="mb-3">
                    <h4 className="text-sm mb-2">Parents (nearest first)</h4>
                    {flow.ancestors.map((a) => (
                        <div key={a.key} style={rowStyle} className="flex gap-2">
                            <JobLink item={a} onOpen={openJob}>{a.queueName} / {a.id}</JobLink>
                            {a.name && <span className="text-sm">{a.name}</span>}
                            <span className={`badge ${!a.exists ? 'badge-primary' : a.failed ? 'badge-error' : a.finished ? 'badge-success' : 'badge-warning'}`}>
                                {!a.exists ? 'removed' : a.failed ? 'failed' : a.finished ? 'finished' : 'waiting on children'}
                            </span>
                        </div>
                    ))}
                </div>
            )}
            {childCount > 0 && (
                <div>
                    <h4 className="text-sm mb-2">
                        Children: {flow.counts.completed} completed, {flow.counts.pending} pending, {flow.counts.failed} failed
                        {flow.counts.ignored > 0 && `, ${flow.counts.ignored} failed and ignored`}
                    </h4>
                    {flow.truncated && <p className="text-xs mb-2" style={muted}>Showing the first {flow.children.length}.</p>}
                    {flow.children.map((c) => (
                        <div key={c.key} style={rowStyle}>
                            <div className="flex gap-2" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
                                <span className={`badge ${STATE_BADGE[c.status] || 'badge-primary'}`}>{c.status}</span>
                                <JobLink item={c} onOpen={openJob}>{c.queueName} / {c.id}</JobLink>
                                {c.name && <span className="text-sm">{c.name}</span>}
                                {!c.exists && <span className="text-xs" style={muted}>(job removed, result kept on parent)</span>}
                            </div>
                            {c.reason && <div className="text-sm mt-1" style={{ color: 'var(--tone-bad)' }}>{c.reason}</div>}
                            {c.value !== undefined && (
                                <pre style={{ ...preStyle, maxHeight: '120px', marginTop: '0.4rem' }}>{pretty(c.value)}</pre>
                            )}
                        </div>
                    ))}
                </div>
            )}
        </>
    );

    const renderData = () => (
        <>
            <div className="flex gap-2 mb-2" style={{ alignItems: 'center' }}>
                <h4 className="text-sm" style={{ margin: 0 }}>Data</h4>
                <button type="button" className="btn btn-secondary btn-small" onClick={() => copy(job.data, 'Data')}><Copy size={14} /> Copy</button>
                {writable && !editing && job.state !== 'active' && (
                    <button type="button" className="btn btn-secondary btn-small" onClick={() => { setDraft(pretty(job.data)); setEditing(true); }}>
                        <Pencil size={14} /> Edit
                    </button>
                )}
            </div>
            {editing ? (
                <>
                    <textarea
                        className="form-input"
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        spellCheck={false}
                        style={{ width: '100%', minHeight: '260px', fontFamily: 'monospace', fontSize: '0.8125rem' }}
                    />
                    <div className="flex gap-2 mt-2">
                        <button type="button" className="btn btn-primary btn-small" disabled={busy} onClick={handleSaveData}><Save size={14} /> Save data</button>
                        <button type="button" className="btn btn-secondary btn-small" onClick={() => setEditing(false)}>Cancel</button>
                    </div>
                </>
            ) : (
                <pre style={preStyle}>{pretty(job.data)}</pre>
            )}
            {job.returnvalue !== null && job.returnvalue !== undefined && (
                <>
                    <div className="flex gap-2 mt-3 mb-2" style={{ alignItems: 'center' }}>
                        <h4 className="text-sm" style={{ margin: 0 }}>Return value</h4>
                        <button type="button" className="btn btn-secondary btn-small" onClick={() => copy(job.returnvalue, 'Return value')}><Copy size={14} /> Copy</button>
                    </div>
                    <pre style={preStyle}>{pretty(job.returnvalue)}</pre>
                </>
            )}
            <h4 className="text-sm mt-3 mb-2">Options</h4>
            <pre style={preStyle}>{pretty(job.opts)}</pre>
        </>
    );

    const body = () => {
        if (loading && !detail) return <p className="text-sm" style={muted}>Loading job…</p>;
        if (error) return <div className="alert alert-error">{error}</div>;
        if (!job) return null;
        switch (tab) {
            case 'timeline': return renderTimeline();
            case 'attempts': return renderAttempts();
            case 'logs': return renderLogs();
            case 'flow': return flow?.isFlow ? renderFlow() : renderOverview();
            case 'data': return renderData();
            default: return renderOverview();
        }
    };

    // Portal to <body>: an ancestor with a transform (the tab fade-in) would
    // otherwise become the containing block of this fixed overlay.
    return createPortal(
        <div
            className="modal-overlay"
            onClick={onClose}
            style={{ position: 'fixed', inset: 0, zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--overlay)' }}
        >
            <div
                className="modal"
                role="dialog"
                aria-label={`Job ${jobId}`}
                onClick={(e) => e.stopPropagation()}
                style={{ width: '92%', maxWidth: '900px', height: 'min(85vh, 780px)', display: 'flex', flexDirection: 'column', margin: 0 }}
            >
                <div className="modal-header">
                    <div className="flex gap-2" style={{ alignItems: 'center', flexWrap: 'wrap', minWidth: 0 }}>
                        {history.length > 0 && (
                            <button type="button" className="btn btn-secondary btn-small" onClick={goBack} title="Back to the previous job">←</button>
                        )}
                        <h3 className="modal-title" style={{ margin: 0 }}>{job?.name || 'Job'}</h3>
                        {job && <span className={`badge ${STATE_BADGE[job.state] || 'badge-primary'}`}>{job.state}</span>}
                        <span className="text-xs" style={muted}>{queueName} / <code>{jobId}</code></span>
                        <button type="button" className="btn btn-secondary btn-small" onClick={() => copy(jobId, 'Job id')} title="Copy job id" style={{ padding: '0.2rem 0.4rem' }}>
                            <Copy size={12} />
                        </button>
                    </div>
                    <button className="modal-close" onClick={onClose} aria-label="Close"><X size={20} /></button>
                </div>

                <div className="flex gap-1" style={{ padding: '0 1rem', flexWrap: 'wrap', borderBottom: '1px solid var(--border-color)' }}>
                    {tabs.map(([key, label]) => (
                        <button
                            key={key}
                            type="button"
                            className={tab === key ? 'btn btn-primary btn-small' : 'btn btn-secondary btn-small'}
                            style={{ marginBottom: '0.5rem' }}
                            onClick={() => setTab(key)}
                        >
                            {key === 'flow' && <GitBranch size={14} />} {label}
                        </button>
                    ))}
                </div>

                <div style={{ overflowY: 'auto', padding: '1rem', flex: 1 }}>{body()}</div>

                {job && (
                    <div className="flex gap-2" style={{ padding: '0.75rem 1rem', borderTop: '1px solid var(--border-color)', flexWrap: 'wrap', alignItems: 'center' }}>
                        <button type="button" className="btn btn-secondary btn-small" disabled={loading} onClick={load}><RefreshCw size={14} /> Refresh</button>
                        {!writable && <span className="text-xs" style={muted}>View only</span>}
                        {writable && (<>
                        {(job.state === 'failed' || job.state === 'completed') && (
                            <button type="button" className="btn btn-success btn-small" disabled={busy}
                                onClick={async () => {
                                    // Ask first only when the evidence says a retry will repeat the failure.
                                    if (job.state === 'failed' && detail.retry?.verdict === 'unlikely') {
                                        const ok = await confirm(retryConfirm(detail.retry, { title: 'Retry job', message: 'Move this job back to waiting?', confirmText: 'Retry' }));
                                        if (!ok) return;
                                    }
                                    act(() => api.retryJob(connectionId, queueName, jobId), 'Job queued for retry');
                                }}>
                                <RotateCw size={14} /> Retry
                            </button>
                        )}
                        {job.state === 'delayed' && (
                            <>
                                <button type="button" className="btn btn-primary btn-small" disabled={busy}
                                    onClick={() => act(() => api.promoteJob(connectionId, queueName, jobId), 'Job promoted')}>
                                    <ArrowUp size={14} /> Run now
                                </button>
                                <input
                                    className="form-input"
                                    type="number"
                                    min="0"
                                    placeholder="minutes"
                                    aria-label="New delay in minutes"
                                    value={delayMinutes}
                                    onChange={(e) => setDelayMinutes(e.target.value)}
                                    style={{ width: '90px', padding: '0.3rem 0.5rem' }}
                                />
                                <button type="button" className="btn btn-secondary btn-small" disabled={busy || delayMinutes === ''} onClick={handleReschedule}>
                                    <Clock size={14} /> Reschedule
                                </button>
                            </>
                        )}
                        <button type="button" className="btn btn-secondary btn-small" disabled={busy} onClick={handleDuplicate}>
                            <CopyPlus size={14} /> Add copy
                        </button>
                        <div style={{ marginLeft: 'auto' }} className="flex gap-2">
                            {childCount > 0 && (
                                <label className="text-xs flex gap-1" style={{ alignItems: 'center' }}>
                                    <input type="checkbox" checked={removeChildren} onChange={(e) => setRemoveChildren(e.target.checked)} />
                                    with children
                                </label>
                            )}
                            <button type="button" className="btn btn-danger btn-small" disabled={busy} onClick={handleRemove}>
                                <Trash2 size={14} /> Remove
                            </button>
                        </div>
                        </>)}
                    </div>
                )}
            </div>
        </div>,
        document.body
    );
}
