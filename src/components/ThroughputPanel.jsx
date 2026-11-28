import { useState, useEffect, useCallback, useRef } from 'react';
import { RefreshCw, Eye, EyeOff, AlertTriangle, ChevronDown, ChevronRight, Timer } from 'lucide-react';
import { api } from '../utils/api';
import { useToast } from './Toast';
import BacklogHistory from './BacklogHistory';
import DuplicateAnalysis from './DuplicateAnalysis';
import { formatDuration, formatTimestamp } from '../utils/dateUtils';

const WINDOW_OPTIONS = [
    { value: 5, label: 'Last 5 min' },
    { value: 15, label: 'Last 15 min' },
    { value: 30, label: 'Last 30 min' },
    { value: 60, label: 'Last hour' },
    { value: 180, label: 'Last 3 hours' },
];

const STATE_META = {
    draining: { label: 'Draining', className: 'badge-success' },
    growing: { label: 'Growing', className: 'badge-error' },
    stalled: { label: 'Stalled', className: 'badge-error' },
    paused: { label: 'Paused', className: 'badge-warning' },
    'keeping-up': { label: 'Keeping up', className: 'badge-info' },
    busy: { label: 'Busy', className: 'badge-info' },
    idle: { label: 'Idle', className: 'badge-primary' },
};

const num = (value) => (value ?? 0).toLocaleString(undefined, { maximumFractionDigits: 2 });

// Per-minute completed vs added, drawn with plain divs (no chart dependency).
function MinuteSeries({ series }) {
    if (!series || series.length === 0) {
        return (
            <p className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
                No per-minute data in this window.
            </p>
        );
    }

    const peak = Math.max(1, ...series.map(p => Math.max(p.completed + p.failed, p.added)));

    return (
        <div>
            <div className="flex gap-2 mb-2 text-xs" style={{ color: 'var(--text-tertiary)' }}>
                <span><span style={{ display: 'inline-block', width: 10, height: 10, background: 'var(--tone-good)', borderRadius: 2, marginRight: 4 }} />Processed</span>
                <span><span style={{ display: 'inline-block', width: 10, height: 10, background: 'var(--tone-bad)', borderRadius: 2, marginRight: 4 }} />Failed</span>
                <span><span style={{ display: 'inline-block', width: 10, height: 10, background: 'var(--tone-info)', borderRadius: 2, marginRight: 4 }} />Added</span>
                <span style={{ marginLeft: 'auto' }}>peak {peak}/min</span>
            </div>

            <div style={{ display: 'flex', alignItems: 'flex-end', gap: 3, height: 120, overflowX: 'auto' }}>
                {series.map((point) => {
                    const done = point.completed + point.failed;
                    const label = `${new Date(point.minute).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}\n`
                        + `completed ${point.completed}\nfailed ${point.failed}\nadded ${point.added}`;
                    return (
                        <div
                            key={point.minute}
                            title={label}
                            style={{ display: 'flex', alignItems: 'flex-end', gap: 1, minWidth: 8, height: '100%' }}
                        >
                            <div style={{ width: 5, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', height: '100%' }}>
                                {point.failed > 0 && (
                                    <div style={{ height: `${(point.failed / peak) * 100}%`, background: 'var(--tone-bad)', borderRadius: '2px 2px 0 0' }} />
                                )}
                                <div style={{ height: `${(point.completed / peak) * 100}%`, background: 'var(--tone-good)' }} />
                            </div>
                            <div
                                style={{
                                    width: 5,
                                    height: `${(point.added / peak) * 100}%`,
                                    background: 'var(--tone-info)',
                                    borderRadius: '2px 2px 0 0',
                                    alignSelf: 'flex-end',
                                }}
                            />
                            {done === 0 && point.added === 0 && <div style={{ width: 1, height: 1 }} />}
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

export default function ThroughputPanel({ connectionId }) {
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(false);
    const [windowMinutes, setWindowMinutes] = useState(15);
    const [isWatching, setIsWatching] = useState(false);
    const [showIdle, setShowIdle] = useState(false);
    const [expanded, setExpanded] = useState(null);
    const [detail, setDetail] = useState(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [workers, setWorkers] = useState(null);
    const loadInFlight = useRef(false);
    const toast = useToast();

    const load = useCallback(async (showLoader = false) => {
        if (!connectionId) return;
        // Skip this refresh tick if the previous one is still running. The
        // all-queues query can be slow on a congested Redis, and overlapping
        // refreshes pile up on the single shared connection.
        if (loadInFlight.current) return;

        loadInFlight.current = true;
        if (showLoader) setLoading(true);
        try {
            const [result, workerInfo] = await Promise.all([
                api.getThroughput(connectionId, windowMinutes),
                api.getWorkers(connectionId).catch(() => null),
            ]);
            if (!result || !Array.isArray(result.queues)) {
                throw new Error(result?.error || 'Unexpected response');
            }
            setData(result);
            setWorkers(workerInfo);
        } catch (err) {
            toast.error(`Failed to load throughput: ${err.message || 'Unknown error'}`);
        } finally {
            loadInFlight.current = false;
            setLoading(false);
        }
    }, [connectionId, windowMinutes]);

    useEffect(() => {
        load(true);
        if (!isWatching) return;
        const interval = setInterval(() => load(false), 20000);
        return () => clearInterval(interval);
    }, [load, isWatching]);

    const toggleExpanded = async (queueName) => {
        if (expanded === queueName) {
            setExpanded(null);
            setDetail(null);
            return;
        }
        setExpanded(queueName);
        setDetail(null);
        setDetailLoading(true);
        try {
            const result = await api.getQueueThroughput(connectionId, queueName, windowMinutes);
            setDetail(result);
        } catch (err) {
            toast.error('Failed to load queue detail');
        } finally {
            setDetailLoading(false);
        }
    };

    const totals = data?.totals;
    const queues = (data?.queues || [])
        .filter(q => showIdle || q.backlog.total > 0 || q.events.completed > 0 || q.events.added > 0)
        .sort((a, b) => (b.backlog.ready - a.backlog.ready) || (b.rate.processedPerMin - a.rate.processedPerMin));

    // How much of the requested window a queue's numbers really cover. Live
    // reads are capped per queue, so busy queues cover only minutes.
    const coverage = (q) => {
        if (!q.window?.truncated) return null;
        return q.window.source === 'history'
            ? `${formatDuration(q.window.effectiveMs)} of samples`
            : `last ${formatDuration(q.window.effectiveMs)} only`;
    };
    const inFlightLabel = (v) => (v > 0 && v < 0.1 ? '<0.1' : `~${Math.round(v * 10) / 10}`);

    return (
        <div>
            {/* Controls */}
            <div className="card mb-4">
                <div className="flex gap-2 items-center" style={{ flexWrap: 'wrap' }}>
                    <select
                        value={windowMinutes}
                        onChange={(e) => setWindowMinutes(parseInt(e.target.value))}
                        style={{
                            padding: '0.75rem 1rem',
                            borderRadius: '8px',
                            border: '1px solid var(--border-color)',
                            background: 'var(--bg-tertiary)',
                            color: 'var(--text-primary)',
                            fontSize: '0.875rem',
                            cursor: 'pointer',
                        }}
                    >
                        {WINDOW_OPTIONS.map(opt => (
                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                    </select>

                    <button
                        onClick={() => setShowIdle(!showIdle)}
                        className={showIdle ? 'btn btn-primary btn-small' : 'btn btn-secondary btn-small'}
                    >
                        {showIdle ? 'Showing idle queues' : 'Hiding idle queues'}
                    </button>

                    <div style={{ flex: 1 }} />

                    <button
                        onClick={() => setIsWatching(!isWatching)}
                        className={isWatching ? 'btn btn-primary' : 'btn btn-secondary'}
                        title={isWatching ? 'Stop auto-refresh' : 'Auto-refresh every 20s'}
                        style={{ padding: '0.75rem 1rem', display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.875rem' }}
                    >
                        {isWatching ? <Eye size={16} /> : <EyeOff size={16} />}
                        {isWatching ? 'Watching' : 'Watch'}
                    </button>

                    <button
                        onClick={() => load(true)}
                        className="btn btn-secondary"
                        disabled={loading}
                        title="Refresh"
                        style={{ padding: '0.75rem 1rem' }}
                    >
                        <RefreshCw size={16} style={{ animation: loading ? 'spin 1s linear infinite' : 'none' }} />
                    </button>
                </div>
                {data && (
                    <p className="text-xs" style={{ color: 'var(--text-tertiary)', margin: '0.75rem 0 0' }}>
                        {data.source === 'history'
                            ? 'Rates are averages of the per-minute samples the dashboard stores, so they cover the whole window (minutes when a queue was idle count as zero). Waiting, running and scheduled counts are live.'
                            : 'Read live from each queue\'s event stream. A busy queue\'s numbers may cover only the last few minutes; the row says so. Choose a longer window for averages from stored history.'}
                    </p>
                )}
            </div>

            {loading && !data ? (
                <div className="flex justify-center" style={{ padding: '3rem' }}>
                    <div className="spinner"></div>
                </div>
            ) : !data ? null : (
                <>
                    {/* Totals */}
                    <div className="grid grid-4 gap-2 mb-4">
                        <div className="card">
                            <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>Processed / min</div>
                            <div className="font-bold" style={{ fontSize: '1.75rem', color: 'var(--tone-good)' }}>
                                {num(totals.processedPerMin)}
                            </div>
                            <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                                {num(totals.processedPerHour)} / hour
                            </div>
                        </div>
                        <div className="card">
                            <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>Incoming / min</div>
                            <div className="font-bold" style={{ fontSize: '1.75rem', color: 'var(--tone-info)' }}>
                                {num(totals.addedPerMin)}
                            </div>
                            <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                                {num(Math.round(totals.addedPerMin * 60))} / hour
                            </div>
                        </div>
                        <div className="card">
                            <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>Incoming minus processed / min</div>
                            <div
                                className="font-bold"
                                style={{
                                    fontSize: '1.75rem',
                                    color: totals.trend === 'growing' ? 'var(--tone-bad)' : totals.trend === 'shrinking' ? 'var(--tone-good)' : 'var(--text-primary)',
                                }}
                            >
                                {totals.backlogChangePerMin > 0 ? '+' : ''}{num(totals.backlogChangePerMin)}
                            </div>
                            <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                                {totals.trend === 'steady' ? 'in and out balanced' : `backlog ${totals.trend}`}
                            </div>
                        </div>
                        <div className="card">
                            <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>Waiting to run</div>
                            <div className="font-bold" style={{ fontSize: '1.75rem', color: totals.ready > 0 ? 'var(--signal-ink)' : 'var(--text-tertiary)' }}>
                                {num(totals.ready)}
                            </div>
                            <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                                {totals.ready === 0
                                    ? 'nothing waiting'
                                    : totals.readyClearsInMs === null ? 'not shrinking' : `clears in ~${formatDuration(totals.readyClearsInMs)}`}
                                {' · '}{num(totals.running)} running · {num(totals.scheduled)} scheduled
                            </div>
                        </div>
                    </div>

                    {/* Persisted trend across all queues */}
                    <div className="card mb-4">
                        <BacklogHistory connectionId={connectionId} />
                    </div>

                    {/* Per queue */}
                    <div className="card">
                        <div className="flex justify-between items-center mb-3">
                            <h4 style={{ margin: 0 }}>Per queue</h4>
                            <span className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
                                {queues.length} shown
                            </span>
                        </div>

                        {queues.length === 0 ? (
                            <div className="text-center" style={{ padding: '2rem', color: 'var(--text-tertiary)' }}>
                                No queue activity in this window.
                            </div>
                        ) : (
                            <div className="table-container">
                                <table>
                                    <thead>
                                        <tr>
                                            <th>Queue</th>
                                            <th>State</th>
                                            <th title="Jobs ready and waiting for a worker. Delayed jobs are scheduled for later and running ones are being worked on; neither is backlog.">Waiting</th>
                                            <th>Processed/min</th>
                                            <th>Incoming/min</th>
                                            <th>Avg time</th>
                                            <th>p95</th>
                                            <th title="Attached worker connections / in-flight jobs implied by the observed rate">
                                                Workers
                                            </th>
                                            <th>Clears in</th>
                                            <th>If input stops</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {queues.map((q) => {
                                            const meta = STATE_META[q.state] || STATE_META.idle;
                                            const isOpen = expanded === q.name;
                                            return [
                                                <tr
                                                    key={q.name}
                                                    onClick={() => toggleExpanded(q.name)}
                                                    style={{ cursor: 'pointer' }}
                                                >
                                                    <td>
                                                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                                                            {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                                            {q.name}
                                                        </span>
                                                        {coverage(q) && (
                                                            <div className="text-xs" style={{ color: 'var(--text-tertiary)', paddingLeft: '1.2rem' }} title="Rates for this queue cover less than the selected window">
                                                                {coverage(q)}
                                                            </div>
                                                        )}
                                                    </td>
                                                    <td><span className={`badge ${meta.className}`}>{meta.label}</span></td>
                                                    <td>
                                                        <span className="font-bold">{num(q.backlog.ready)}</span>
                                                        {(q.backlog.running > 0 || q.backlog.scheduled > 0) && (
                                                            <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                                                                {[q.backlog.running > 0 && `${num(q.backlog.running)} running`, q.backlog.scheduled > 0 && `${num(q.backlog.scheduled)} scheduled`].filter(Boolean).join(' · ')}
                                                            </div>
                                                        )}
                                                    </td>
                                                    <td style={{ color: 'var(--tone-good)' }}>{num(q.rate.processedPerMin)}</td>
                                                    <td style={{ color: 'var(--tone-info)' }}>{num(q.rate.addedPerMin)}</td>
                                                    <td>{formatDuration(q.duration.avgMs)}</td>
                                                    <td className="text-xs" title={q.duration.p95IsWorstMinute ? 'Worst per-minute p95 in the window' : undefined}>
                                                        {formatDuration(q.duration.p95Ms)}{q.duration.p95IsWorstMinute ? ' (worst min)' : ''}
                                                    </td>
                                                    <td className="text-xs">
                                                        {(() => {
                                                            const attached = workers?.byQueue?.[q.name]?.workers?.length;
                                                            const inFlight = q.estimatedConcurrency;
                                                            if (attached === undefined && inFlight === null) return 'n/a';
                                                            const parts = [];
                                                            if (attached !== undefined) {
                                                                parts.push(
                                                                    <span
                                                                        key="attached"
                                                                        style={{ color: attached === 0 && q.backlog.ready > 0 ? 'var(--tone-bad)' : 'inherit' }}
                                                                    >
                                                                        {attached} attached
                                                                    </span>
                                                                );
                                                            }
                                                            if (inFlight !== null && inFlight !== undefined) {
                                                                parts.push(
                                                                    <span key="inflight" style={{ color: 'var(--text-tertiary)' }}>
                                                                        {' '}· {inFlightLabel(inFlight)} in flight
                                                                    </span>
                                                                );
                                                            }
                                                            return parts;
                                                        })()}
                                                    </td>
                                                    <td>
                                                        {q.eta.atNetRateMs
                                                            ? formatDuration(q.eta.atNetRateMs)
                                                            : <span style={{ color: 'var(--text-tertiary)' }}>
                                                                {q.backlog.ready === 0 ? 'nothing waiting' : 'not shrinking'}
                                                            </span>}
                                                    </td>
                                                    <td className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                                                        {q.eta.ignoringIncomingMs ? formatDuration(q.eta.ignoringIncomingMs) : '-'}
                                                    </td>
                                                </tr>,
                                                isOpen && (
                                                    <tr key={`${q.name}-detail`}>
                                                        <td colSpan={10} style={{ background: 'var(--tint-accent)' }}>
                                                            {detailLoading ? (
                                                                <div className="flex justify-center" style={{ padding: '1rem' }}>
                                                                    <div className="spinner"></div>
                                                                </div>
                                                            ) : (
                                                                <div style={{ padding: '0.5rem' }}>
                                                                    <div className="flex gap-2 mb-3" style={{ flexWrap: 'wrap' }}>
                                                                        <span className="badge badge-info">
                                                                            window {formatDuration(q.window.effectiveMs)}
                                                                        </span>
                                                                        <span className="badge badge-primary">
                                                                            {q.window.source === 'history'
                                                                                ? `${num(q.window.samples)} per-minute samples`
                                                                                : `${num(q.window.sampledEvents)} events sampled`}
                                                                        </span>
                                                                        <span className="badge badge-primary">
                                                                            {q.events.estimated ? '~' : ''}completed {num(q.events.completed)} / failed {num(q.events.failed)} / added {num(q.events.added)}
                                                                        </span>
                                                                        {q.wait.samples > 0 && (
                                                                            <span className="badge badge-warning">
                                                                                queue wait avg {formatDuration(q.wait.avgMs)}
                                                                            </span>
                                                                        )}
                                                                        {q.duration.source === 'retained-jobs' && (
                                                                            <span className="badge badge-warning">
                                                                                timings from retained jobs (no recent completions)
                                                                            </span>
                                                                        )}
                                                                        {q.eta.atNetRateClearedAt && (
                                                                            <span className="badge badge-success" style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                                                                                <Timer size={12} /> clears ~{formatTimestamp(q.eta.atNetRateClearedAt)}
                                                                            </span>
                                                                        )}
                                                                    </div>

                                                                    {(() => {
                                                                        const bucket = workers?.byQueue?.[q.name];
                                                                        if (!workers?.supported) {
                                                                            return (
                                                                                <p className="text-xs mb-2" style={{ color: 'var(--text-tertiary)' }}>
                                                                                    Worker list unavailable: this Redis does not permit CLIENT LIST.
                                                                                </p>
                                                                            );
                                                                        }
                                                                        if (!bucket || bucket.workers.length === 0) {
                                                                            return (
                                                                                <p className="text-xs mb-2" style={{ color: q.backlog.total > 0 ? 'var(--tone-bad)' : 'var(--text-tertiary)' }}>
                                                                                    No worker attached to this queue.
                                                                                </p>
                                                                            );
                                                                        }
                                                                        return (
                                                                            <div className="text-xs mb-3" style={{ color: 'var(--text-tertiary)' }}>
                                                                                <strong>{bucket.workers.length} worker connection(s)</strong>
                                                                                {bucket.queueEvents > 0 && ` · ${bucket.queueEvents} event listener(s)`}
                                                                                <ul style={{ margin: '0.25rem 0 0', paddingLeft: '1.1rem' }}>
                                                                                    {bucket.workers.slice(0, 8).map(w => (
                                                                                        <li key={w.id}>
                                                                                            {w.addr}
                                                                                            {w.workerName ? ` (${w.workerName})` : ''}
                                                                                            {' · up '}{formatDuration(w.ageSeconds * 1000)}
                                                                                            {' · idle '}{formatDuration(w.idleSeconds * 1000)}
                                                                                            {w.lastCommand ? ` · ${w.lastCommand}` : ''}
                                                                                            {w.blocked ? ' · waiting for work' : ''}
                                                                                        </li>
                                                                                    ))}
                                                                                </ul>
                                                                            </div>
                                                                        );
                                                                    })()}

                                                                    <MinuteSeries series={detail?.series} />

                                                                    <div style={{ marginTop: '1rem' }}>
                                                                        <BacklogHistory
                                                                            connectionId={connectionId}
                                                                            queueName={q.name}
                                                                            compact
                                                                        />
                                                                    </div>

                                                                    <DuplicateAnalysis
                                                                        connectionId={connectionId}
                                                                        queueName={q.name}
                                                                    />
                                                                </div>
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

                        <p className="text-xs mt-3" style={{ color: 'var(--text-tertiary)', display: 'flex', alignItems: 'flex-start', gap: '0.5rem' }}>
                            <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                            Rates come from each queue's BullMQ event stream, which is capped (~10k events), so a very
                            busy queue reports over a shorter effective window than requested. ETAs extrapolate the
                            current rate and shift as load changes. Processing time excludes queue wait.
                            "Attached" counts worker connections (one per Worker instance), not its concurrency setting;
                            "in flight" is derived from the observed rate and job duration, so a gap between the two
                            means each worker is running fewer jobs in parallel than it could.
                        </p>
                    </div>
                </>
            )}
        </div>
    );
}
