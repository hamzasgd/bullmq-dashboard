import { useState, useEffect, useCallback } from 'react';
import { Activity, LineChart, CalendarClock, Fingerprint, TrendingUp, Search, RefreshCw, Trash2, Unlock, AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { api } from '../utils/api';
import { useConfirm } from './ConfirmDialog';
import { useToast } from './Toast';
import JobInspector from './JobInspector';
import QueueMetrics from './QueueMetrics';
import { usePermissions } from '../utils/permissions';
import { formatTimestamp, formatDuration, formatRelativeTime } from '../utils/dateUtils';

// Queue debugging tools: why jobs aren't moving, schedulers, deduplication
// keys, failure trends and payload search. Any job id opens the inspector.

const muted = { color: 'var(--text-tertiary)' };
const rowStyle = {
    border: '1px solid var(--border-color)', borderRadius: '8px', padding: '0.6rem 0.75rem',
    background: 'var(--bg-tertiary)', marginBottom: '0.5rem',
};
const tableStyle = { width: '100%', fontSize: '0.85rem', borderCollapse: 'collapse' };
const cell = { padding: '0.4rem 0.5rem', borderBottom: '1px solid var(--border-color)', textAlign: 'left', verticalAlign: 'top' };

const LEVEL = {
    error: { badge: 'badge-error', Icon: AlertTriangle, label: 'Problem' },
    warn: { badge: 'badge-warning', Icon: AlertTriangle, label: 'Warning' },
    info: { badge: 'badge-info', Icon: Info, label: 'Note' },
    ok: { badge: 'badge-success', Icon: CheckCircle2, label: 'OK' },
};

const STATUS_BADGE = {
    scheduled: 'badge-success', running: 'badge-info', overdue: 'badge-warning', missing: 'badge-error',
    ended: 'badge-primary', legacy: 'badge-primary', unknown: 'badge-primary',
    active: 'badge-info', ttl: 'badge-success', orphan: 'badge-error', stale: 'badge-warning',
    locked: 'badge-success', 'no-lock': 'badge-error',
};

const STATUS_HELP = {
    overdue: 'Its run time passed but no worker has started it.',
    missing: 'The job for its next run is gone, so it will never fire again. Remove it and re-create it from your app.',
    orphan: 'The job that owns this id is gone, and the key never expires: every add with this id is silently dropped.',
    stale: 'The owning job is gone; the key expires on its own.',
    ttl: 'Owner finished; adds stay deduplicated until the key expires.',
};

function JobId({ id, onOpen }) {
    return (
        <button type="button" className="btn btn-secondary btn-small" style={{ padding: '0.15rem 0.4rem', fontFamily: 'monospace' }} onClick={() => onOpen(id)}>
            {id}
        </button>
    );
}

function useLoader(fn, deps) {
    const [data, setData] = useState(null);
    const [error, setError] = useState(null);
    const [loading, setLoading] = useState(false);
    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            setData(await fn());
        } catch (err) {
            setError(err.message);
        } finally {
            setLoading(false);
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, deps);
    useEffect(() => { load(); }, [load]);
    return { data, error, loading, load };
}

function PanelHeader({ title, loading, onRefresh, children }) {
    return (
        <div className="flex gap-2 mb-3" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <h4 className="text-sm" style={{ margin: 0 }}>{title}</h4>
            {children}
            <button type="button" className="btn btn-secondary btn-small" style={{ marginLeft: 'auto' }} disabled={loading} onClick={onRefresh}>
                <RefreshCw size={14} /> {loading ? 'Loading…' : 'Refresh'}
            </button>
        </div>
    );
}

// --- health -------------------------------------------------------------------

function HealthPanel({ connectionId, queueName, onOpenJob, onChanged }) {
    const { canOperate, canAdminRedis } = usePermissions();
    const { data: h, error, loading, load } = useLoader(() => api.getQueueHealth(connectionId, queueName), [connectionId, queueName]);
    const { confirm } = useConfirm();
    const toast = useToast();
    const [concurrency, setConcurrency] = useState('');
    const [rateMax, setRateMax] = useState('');
    const [rateSeconds, setRateSeconds] = useState('');

    useEffect(() => {
        if (!h) return;
        setConcurrency(h.concurrency ?? '');
        setRateMax(h.rateLimit?.max ?? '');
        setRateSeconds(h.rateLimit ? h.rateLimit.durationMs / 1000 : '');
    }, [h]);

    const run = async (fn, message) => {
        try {
            await fn();
            toast.success(message);
            onChanged?.();
            await load();
        } catch (err) {
            toast.error(err.message);
        }
    };

    const saveLimits = async () => {
        const c = concurrency === '' ? null : Number(concurrency);
        const max = rateMax === '' ? null : Number(rateMax);
        const secs = rateSeconds === '' ? null : Number(rateSeconds);
        if ((max === null) !== (secs === null)) {
            toast.error('Set both the job count and the seconds for a rate limit, or clear both');
            return;
        }
        const ok = await confirm({
            title: 'Change queue limits',
            message: `These limits apply to every worker on ${queueName}. Concurrency: ${c ?? 'none'}. Rate limit: ${max ? `${max} jobs per ${secs}s` : 'none'}.`,
            confirmText: 'Save limits',
        });
        if (!ok) return;
        await run(() => api.setQueueLimits(connectionId, queueName, {
            concurrency: c,
            rateLimit: max ? { max, durationMs: Math.round(secs * 1000) } : null,
        }), 'Limits saved');
    };

    if (error) return <div className="alert alert-error">{error}</div>;
    if (!h) return <p className="text-sm" style={muted}>Checking the queue…</p>;
    const lockless = h.activeJobs.filter((j) => j.status === 'no-lock');

    return (
        <>
            <PanelHeader title="Why jobs are or aren't moving" loading={loading} onRefresh={load} />
            {h.findings.map((f) => {
                const { badge, Icon, label } = LEVEL[f.level];
                return (
                    <div key={f.code} style={rowStyle} className="flex gap-2">
                        <span className={`badge ${badge}`} style={{ alignSelf: 'flex-start' }}><Icon size={12} /> {label}</span>
                        <span className="text-sm">{f.text}</span>
                    </div>
                );
            })}

            <div className="grid grid-2 gap-3 mt-3 mb-3 text-sm">
                <div>
                    <div className="text-xs" style={muted}>Backlog</div>
                    {h.counts.waiting} waiting · {h.counts.active} active · {h.counts.delayed} delayed
                    {h.nextDelayedAt && <div className="text-xs" style={muted}>next delayed job due {formatTimestamp(h.nextDelayedAt)}</div>}
                </div>
                <div>
                    <div className="text-xs" style={muted}>Workers</div>
                    {h.workers === null ? 'unknown' : `${h.workers.length} connected`}
                    {h.workers?.length > 0 && <div className="text-xs" style={muted}>{h.workers.map((w) => w.workerName || w.addr).join(', ')}</div>}
                </div>
                <div>
                    <div className="text-xs" style={muted}>Stalled check</div>
                    {h.stalledCheck.lastAt ? `last ran ${formatRelativeTime(h.stalledCheck.lastAt)}` : 'has not run recently'}
                </div>
                <div>
                    <div className="text-xs" style={muted}>Rate-limit window</div>
                    {h.limiter.ttlMs ? `${h.limiter.count} job(s) used, resets in ${formatDuration(h.limiter.ttlMs)}` : 'no open window'}
                    {h.limiter.ttlMs && canOperate(connectionId) && (
                        <button type="button" className="btn btn-secondary btn-small" style={{ marginLeft: '0.5rem' }}
                            onClick={() => run(() => api.clearRateLimitWindow(connectionId, queueName), 'Rate-limit window cleared')}>
                            Reset window
                        </button>
                    )}
                </div>
            </div>

            {h.activeJobs.length > 0 && (
                <>
                    <h4 className="text-sm mb-2">Active jobs {h.activeChecked < h.counts.active && <span style={muted}>(first {h.activeChecked})</span>}</h4>
                    <table style={tableStyle}>
                        <thead><tr><th style={cell}>Job</th><th style={cell}>Name</th><th style={cell}>Lock</th><th style={cell}>Running for</th><th style={cell}>Stalled</th></tr></thead>
                        <tbody>
                            {[...lockless, ...h.activeJobs.filter((j) => j.status !== 'no-lock')].map((j) => (
                                <tr key={j.id}>
                                    <td style={cell}><JobId id={j.id} onOpen={onOpenJob} /></td>
                                    <td style={cell}>{j.name || '—'}</td>
                                    <td style={cell}>
                                        <span className={`badge ${STATUS_BADGE[j.status]}`}>{j.status === 'no-lock' ? 'no lock' : 'held'}</span>
                                        {j.lockTtlMs && <span className="text-xs" style={muted}> {formatDuration(j.lockTtlMs)} left</span>}
                                    </td>
                                    <td style={cell}>{j.runningMs != null ? formatDuration(j.runningMs) : '—'}</td>
                                    <td style={cell}>{j.stalledCounter ? `${j.stalledCounter}×` : '—'}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </>
            )}

            {h.stalls.topJobs.length > 0 && (
                <div className="mt-3 text-sm">
                    <span style={muted}>Stalled most often recently: </span>
                    {h.stalls.topJobs.map((j) => <span key={j.id} style={{ marginRight: '0.5rem' }}><JobId id={j.id} onOpen={onOpenJob} /> {j.count}×</span>)}
                </div>
            )}

            {canAdminRedis(connectionId) && <>
            <h4 className="text-sm mt-3 mb-2">Global limits</h4>
            <p className="text-xs mb-2" style={muted}>
                Stored on the queue and enforced by every worker (BullMQ 5.x). A worker's own <code>limiter</code> option is not visible here.
            </p>
            <div className="flex gap-2" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
                <label className="text-xs">Concurrency
                    <input className="form-input" type="number" min="1" placeholder="none" value={concurrency}
                        onChange={(e) => setConcurrency(e.target.value)} style={{ width: '90px', marginLeft: '0.4rem', padding: '0.3rem 0.5rem' }} />
                </label>
                <label className="text-xs">Rate limit
                    <input className="form-input" type="number" min="1" placeholder="jobs" value={rateMax}
                        onChange={(e) => setRateMax(e.target.value)} style={{ width: '80px', margin: '0 0.4rem', padding: '0.3rem 0.5rem' }} />
                    per
                    <input className="form-input" type="number" min="0.001" step="any" placeholder="sec" value={rateSeconds}
                        onChange={(e) => setRateSeconds(e.target.value)} style={{ width: '80px', marginLeft: '0.4rem', padding: '0.3rem 0.5rem' }} />
                    s
                </label>
                <button type="button" className="btn btn-primary btn-small" onClick={saveLimits}>Save limits</button>
            </div>
            </>}
        </>
    );
}

// --- schedulers ---------------------------------------------------------------

function describeRepeat(s) {
    if (s.pattern) return `cron ${s.pattern}${s.tz ? ` (${s.tz})` : ''}`;
    if (s.every) return `every ${formatDuration(s.every)}`;
    return '—';
}

function SchedulersPanel({ connectionId, queueName, onOpenJob }) {
    const { canOperate } = usePermissions();
    const { data, error, loading, load } = useLoader(() => api.getSchedulers(connectionId, queueName), [connectionId, queueName]);
    const { confirm } = useConfirm();
    const toast = useToast();

    const remove = async (s) => {
        const ok = await confirm({
            title: 'Remove scheduler',
            message: `Remove scheduler "${s.key}"? It stops creating jobs. If your app calls upsertJobScheduler on start-up, it will come back.`,
            confirmText: 'Remove',
            type: 'danger',
        });
        if (!ok) return;
        try {
            await api.removeScheduler(connectionId, queueName, s.key);
            toast.success('Scheduler removed');
            await load();
        } catch (err) {
            toast.error(err.message);
        }
    };

    if (error) return <div className="alert alert-error">{error}</div>;
    if (!data) return <p className="text-sm" style={muted}>Loading schedulers…</p>;
    return (
        <>
            <PanelHeader title={`Job schedulers (${data.total})`} loading={loading} onRefresh={load}>
                {Object.entries(data.counts).map(([status, n]) => (
                    <span key={status} className={`badge ${STATUS_BADGE[status]}`}>{n} {status}</span>
                ))}
            </PanelHeader>
            {data.total === 0 && <p className="text-sm" style={muted}>No job schedulers or repeatable jobs on this queue.</p>}
            {data.total > data.shown && <p className="text-xs mb-2" style={muted}>Showing the {data.shown} due soonest.</p>}
            {data.schedulers.length > 0 && (
                <table style={tableStyle}>
                    <thead><tr><th style={cell}>Scheduler</th><th style={cell}>Repeats</th><th style={cell}>Next run</th><th style={cell}>Status</th><th style={cell} /></tr></thead>
                    <tbody>
                        {data.schedulers.map((s) => (
                            <tr key={s.key}>
                                <td style={cell}>
                                    <div style={{ wordBreak: 'break-all' }}>{s.key}</div>
                                    <div className="text-xs" style={muted}>job name: {s.name}{s.iterationCount != null && ` · ${s.iterationCount} run(s)${s.limit ? ` of ${s.limit}` : ''}`}</div>
                                </td>
                                <td style={cell}>{describeRepeat(s)}</td>
                                <td style={cell}>
                                    {s.next ? formatTimestamp(s.next) : '—'}
                                    {s.nextJobId && s.status !== 'missing' && <div className="mt-1"><JobId id={s.nextJobId} onOpen={onOpenJob} /></div>}
                                </td>
                                <td style={cell}>
                                    <span className={`badge ${STATUS_BADGE[s.status]}`}>{s.status}</span>
                                    {s.overdueMs && <span className="text-xs" style={muted}> by {formatDuration(s.overdueMs)}</span>}
                                    {STATUS_HELP[s.status] && <div className="text-xs mt-1" style={muted}>{STATUS_HELP[s.status]}</div>}
                                </td>
                                <td style={cell}>
                                    {canOperate(connectionId) && <button type="button" className="btn btn-danger btn-small" onClick={() => remove(s)} title="Remove scheduler"><Trash2 size={14} /></button>}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </>
    );
}

// --- deduplication ------------------------------------------------------------

function DedupPanel({ connectionId, queueName, onOpenJob }) {
    const { canOperate } = usePermissions();
    const [refreshTick, setRefreshTick] = useState(0);
    // The first load may reuse the connection's shared scan; Refresh rescans.
    const { data, error, loading } = useLoader(() => api.getDedupKeys(connectionId, queueName, refreshTick > 0), [connectionId, queueName, refreshTick]);
    const load = () => setRefreshTick((n) => n + 1);
    const { confirm } = useConfirm();
    const toast = useToast();

    const release = async (d) => {
        const ok = await confirm({
            title: 'Release deduplication id',
            message: `Delete the key for "${d.dedupId}"? The next job added with this id will be accepted. The job it points to is not touched.`,
            confirmText: 'Release',
        });
        if (!ok) return;
        try {
            await api.releaseDedupKey(connectionId, queueName, d.dedupId);
            toast.success('Deduplication id released');
            await load();
        } catch (err) {
            toast.error(err.message);
        }
    };

    if (error) return <div className="alert alert-error">{error}</div>;
    if (!data) return <p className="text-sm" style={muted}>Scanning deduplication keys…</p>;
    return (
        <>
            <PanelHeader title={`Deduplication ids (${data.total}${data.partial ? '+' : ''})`} loading={loading} onRefresh={load}>
                {Object.entries(data.counts).map(([status, n]) => (
                    <span key={status} className={`badge ${STATUS_BADGE[status]}`}>{n} {status}</span>
                ))}
            </PanelHeader>
            {data.partial && <p className="text-xs mb-2" style={muted}>Scan stopped early; showing the first {data.keys.length}.</p>}
            {data.droppedRecently.length > 0 && (
                <div className="alert alert-info text-sm mb-3">
                    In the last {data.eventsScanned} events, adds were dropped as duplicates for:{' '}
                    {data.droppedRecently.slice(0, 8).map((d) => `${d.dedupId} (${d.dropped}×)`).join(', ')}
                </div>
            )}
            {data.keys.length === 0 && <p className="text-sm" style={muted}>No deduplication keys. Jobs added with a <code>deduplication</code> option create one.</p>}
            {data.keys.length > 0 && (
                <table style={tableStyle}>
                    <thead><tr><th style={cell}>Deduplication id</th><th style={cell}>Owner job</th><th style={cell}>Expires</th><th style={cell}>Status</th><th style={cell} /></tr></thead>
                    <tbody>
                        {data.keys.map((d) => (
                            <tr key={d.dedupId}>
                                <td style={{ ...cell, wordBreak: 'break-all' }}>
                                    {d.dedupId}
                                    {d.droppedRecently > 0 && <div className="text-xs" style={muted}>dropped {d.droppedRecently} add(s) recently</div>}
                                </td>
                                <td style={cell}>
                                    {d.jobState === 'removed' ? <span style={muted}>{d.jobId} (removed)</span> : <JobId id={d.jobId} onOpen={onOpenJob} />}
                                    {d.jobState !== 'removed' && <div className="text-xs" style={muted}>{d.jobState}</div>}
                                </td>
                                <td style={cell}>{d.ttlMs ? `in ${formatDuration(d.ttlMs)}` : 'never'}</td>
                                <td style={cell}>
                                    <span className={`badge ${STATUS_BADGE[d.status]}`}>{d.status}</span>
                                    {STATUS_HELP[d.status] && <div className="text-xs mt-1" style={muted}>{STATUS_HELP[d.status]}</div>}
                                </td>
                                <td style={cell}>
                                    {canOperate(connectionId) && <button type="button" className="btn btn-secondary btn-small" onClick={() => release(d)} title="Release this id"><Unlock size={14} /></button>}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </>
    );
}

// --- failure trends -------------------------------------------------------------

// One series (failures per bucket): single hue, thin bars with 2px gaps,
// rounded tops on the baseline, a hover tooltip per bar.
function FailureBars({ starts, totals, completed, bucketMs }) {
    const [hover, setHover] = useState(null);
    const width = 640;
    const height = 120;
    const max = Math.max(1, ...totals);
    const slot = width / totals.length;
    const barW = Math.max(2, slot - 2);
    return (
        <div style={{ position: 'relative' }}>
            <svg viewBox={`0 0 ${width} ${height + 18}`} width="100%" role="img" aria-label="Failed jobs per time bucket">
                <line x1="0" x2={width} y1={height} y2={height} stroke="var(--border-color)" />
                {totals.map((n, i) => {
                    const h = n === 0 ? 0 : Math.max(3, (n / max) * (height - 8));
                    return (
                        <g key={starts[i]} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
                            <rect x={i * slot} y={0} width={slot} height={height} fill="transparent" />
                            {h > 0 && <rect x={i * slot + 1} y={height - h} width={barW} height={h} rx="2" fill="var(--accent-primary)" opacity={hover === null || hover === i ? 1 : 0.55} />}
                        </g>
                    );
                })}
                <text x="0" y={height + 14} fontSize="10" fill="var(--text-tertiary)">{formatTimestamp(starts[0])}</text>
                <text x={width} y={height + 14} fontSize="10" fill="var(--text-tertiary)" textAnchor="end">now</text>
                <text x="2" y="10" fontSize="10" fill="var(--text-tertiary)">{max}</text>
            </svg>
            {hover !== null && (
                <div className="text-xs" style={{ position: 'absolute', top: 0, left: `${Math.min(75, (hover / totals.length) * 100)}%`, background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: '6px', padding: '0.35rem 0.5rem', pointerEvents: 'none' }}>
                    <div>{formatTimestamp(starts[hover])} + {formatDuration(bucketMs)}</div>
                    <div><strong>{totals[hover]}</strong> failed · {completed?.[hover] ?? 0} completed</div>
                </div>
            )}
        </div>
    );
}

function Sparkline({ series }) {
    const max = Math.max(1, ...series);
    const w = 120;
    const h = 22;
    const step = w / series.length;
    return (
        <svg width={w} height={h} aria-hidden="true">
            {series.map((n, i) => n > 0 && (
                <rect key={i} x={i * step} y={h - Math.max(2, (n / max) * h)} width={Math.max(1, step - 1)} height={Math.max(2, (n / max) * h)} fill="var(--accent-primary)" />
            ))}
        </svg>
    );
}

function TrendsPanel({ connectionId, queueName, onOpenJob }) {
    const [hours, setHours] = useState(24);
    const { data, error, loading, load } = useLoader(() => api.getFailureTrends(connectionId, queueName, hours, 24), [connectionId, queueName, hours]);
    const [open, setOpen] = useState(null);

    if (error) return <div className="alert alert-error">{error}</div>;
    if (!data) return <p className="text-sm" style={muted}>Loading failures…</p>;
    const done = data.total + data.completed.reduce((a, b) => a + b, 0);
    return (
        <>
            <PanelHeader title={`Failures in the last ${hours}h: ${data.total}${data.sampled ? '+' : ''}`} loading={loading} onRefresh={load}>
                <select className="form-select" value={hours} onChange={(e) => setHours(Number(e.target.value))} style={{ width: 'auto', padding: '0.25rem 0.5rem' }}>
                    {[1, 6, 24, 72, 168].map((hrs) => <option key={hrs} value={hrs}>{hrs < 24 ? `${hrs}h` : `${hrs / 24}d`}</option>)}
                </select>
                {done > 0 && <span className="text-xs" style={muted}>{((data.total / done) * 100).toFixed(1)}% of finished jobs failed</span>}
            </PanelHeader>
            <p className="text-xs mb-2" style={muted}>
                Counts only jobs still stored in Redis: jobs removed on completion or failure (removeOnComplete / removeOnFail) are not included.
                {data.sampled && ' Only the newest 5000 failures were read.'}
            </p>
            {data.total === 0 ? (
                <p className="text-sm" style={muted}>No failures in this window.</p>
            ) : (
                <>
                    <FailureBars starts={data.starts} totals={data.totals} completed={data.completed} bucketMs={data.bucketMs} />
                    <table style={{ ...tableStyle, marginTop: '0.75rem' }}>
                        <thead><tr><th style={cell}>Cause</th><th style={cell}>Failures</th><th style={cell}>Over time</th><th style={cell}>Last seen</th></tr></thead>
                        <tbody>
                            {data.causes.map((c) => (
                                <tr key={c.key}>
                                    <td style={{ ...cell, wordBreak: 'break-word', maxWidth: '360px' }}>
                                        <code className="text-xs">{c.key}</code>
                                        {c.isNew && <span className="badge badge-warning" style={{ marginLeft: '0.4rem' }}>new</span>}
                                        {c.rising && <span className="badge badge-warning" style={{ marginLeft: '0.4rem' }}>rising</span>}
                                        <div>
                                            <button type="button" className="btn btn-secondary btn-small mt-1" onClick={() => setOpen(open === c.key ? null : c.key)}>
                                                {open === c.key ? 'Hide jobs' : 'Show jobs'}
                                            </button>
                                        </div>
                                        {open === c.key && (
                                            <div className="flex gap-1 mt-1" style={{ flexWrap: 'wrap' }}>
                                                {c.jobIds.map((id) => <JobId key={id} id={id} onOpen={onOpenJob} />)}
                                            </div>
                                        )}
                                    </td>
                                    <td style={cell}>{c.count}</td>
                                    <td style={cell}><Sparkline series={c.series} /></td>
                                    <td style={cell}>{formatRelativeTime(c.lastAt)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                    {data.otherCauses > 0 && <p className="text-xs mt-2" style={muted}>{data.otherCauses} more cause(s) not shown.</p>}
                </>
            )}
        </>
    );
}

// --- payload search ------------------------------------------------------------

const OPS = [
    ['eq', 'equals'], ['neq', 'is not'], ['contains', 'contains'], ['starts', 'starts with'],
    ['gt', '>'], ['lt', '<'], ['exists', 'is set'], ['missing', 'is not set'],
];
const STATES = ['waiting', 'active', 'delayed', 'prioritized', 'waiting-children', 'failed', 'completed'];

function SearchPanel({ connectionId, queueName, onOpenJob }) {
    const [path, setPath] = useState('');
    const [op, setOp] = useState('eq');
    const [value, setValue] = useState('');
    const [states, setStates] = useState(['waiting', 'active', 'delayed', 'failed', 'completed']);
    const [result, setResult] = useState(null);
    const [busy, setBusy] = useState(false);
    const toast = useToast();
    const needsValue = !['exists', 'missing'].includes(op);

    const search = async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
            setResult(await api.searchPayloads(connectionId, queueName, { path, op, value, states }));
        } catch (err) {
            toast.error(err.message);
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            <h4 className="text-sm mb-2">Find jobs by a field in their data</h4>
            <p className="text-xs mb-3" style={muted}>
                The field is read inside Redis, so payloads never cross the network. Use a dotted path like <code>user.id</code> or <code>order.total</code>,
                or <code>@name</code> for the job name. Compares plain values (text, numbers, true/false); objects and lists count as not set.
            </p>
            <form onSubmit={search} className="flex gap-2" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
                <input className="form-input" placeholder="field path, e.g. user.id" value={path} onChange={(e) => setPath(e.target.value)}
                    aria-label="Field path" style={{ width: '220px', padding: '0.35rem 0.5rem' }} required />
                <select className="form-select" value={op} onChange={(e) => setOp(e.target.value)} aria-label="Operator" style={{ width: 'auto', padding: '0.35rem 0.5rem' }}>
                    {OPS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                </select>
                {needsValue && (
                    <input className="form-input" placeholder="value" value={value} onChange={(e) => setValue(e.target.value)}
                        aria-label="Value" style={{ width: '200px', padding: '0.35rem 0.5rem' }} required />
                )}
                <button type="submit" className="btn btn-primary btn-small" disabled={busy}><Search size={14} /> {busy ? 'Searching…' : 'Search'}</button>
            </form>
            <div className="flex gap-2 mt-2 text-xs" style={{ flexWrap: 'wrap' }}>
                {STATES.map((st) => (
                    <label key={st} className="flex gap-1" style={{ alignItems: 'center' }}>
                        <input type="checkbox" checked={states.includes(st)}
                            onChange={(e) => setStates(e.target.checked ? [...states, st] : states.filter((x) => x !== st))} />
                        {st}
                    </label>
                ))}
            </div>
            {result && (
                <div className="mt-3">
                    <p className="text-xs mb-2" style={muted}>
                        {result.matches.length} match(es) in {result.scanned} job(s) read
                        {result.limitHit && ' (stopped at 100 matches)'}
                        {result.partial && ' (stopped early: time or scan limit reached, older jobs not searched)'}
                    </p>
                    {result.matches.length > 0 && (
                        <table style={tableStyle}>
                            <thead><tr><th style={cell}>Job</th><th style={cell}>State</th><th style={cell}>Name</th><th style={cell}>Value</th><th style={cell}>Created</th></tr></thead>
                            <tbody>
                                {result.matches.map((m) => (
                                    <tr key={`${m.state}-${m.id}`}>
                                        <td style={cell}><JobId id={m.id} onOpen={onOpenJob} /></td>
                                        <td style={cell}>{m.state}</td>
                                        <td style={cell}>{m.name}</td>
                                        <td style={{ ...cell, wordBreak: 'break-all' }}>{m.value ?? <span style={muted}>not set</span>}</td>
                                        <td style={cell}>{formatTimestamp(m.timestamp)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    )}
                </div>
            )}
        </>
    );
}

// --- container -------------------------------------------------------------------

const TABS = [
    ['health', 'Health', Activity],
    ['history', 'History', LineChart],
    ['schedulers', 'Schedulers', CalendarClock],
    ['dedup', 'Deduplication', Fingerprint],
    ['trends', 'Error trends', TrendingUp],
    ['search', 'Payload search', Search],
];

export default function QueueDebug({ connectionId, queueName, onChanged }) {
    const [tab, setTab] = useState('health');
    const [inspecting, setInspecting] = useState(null);
    const props = { connectionId, queueName, onOpenJob: setInspecting, onChanged };

    return (
        <div className="card mb-4">
            <div className="flex gap-2 mb-3" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
                <h3 style={{ margin: 0, fontSize: '1.05rem' }}>Debug</h3>
                {TABS.map(([key, label, Icon]) => (
                    <button key={key} type="button" className={tab === key ? 'btn btn-primary btn-small' : 'btn btn-secondary btn-small'} onClick={() => setTab(key)}>
                        <Icon size={14} /> {label}
                    </button>
                ))}
            </div>
            {tab === 'health' && <HealthPanel {...props} />}
            {tab === 'history' && <QueueMetrics connectionId={connectionId} queueName={queueName} />}
            {tab === 'schedulers' && <SchedulersPanel {...props} />}
            {tab === 'dedup' && <DedupPanel {...props} />}
            {tab === 'trends' && <TrendsPanel {...props} />}
            {tab === 'search' && <SearchPanel {...props} />}
            {inspecting && (
                <JobInspector connectionId={connectionId} queueName={queueName} jobId={inspecting}
                    onClose={() => setInspecting(null)} onChanged={onChanged} />
            )}
        </div>
    );
}
