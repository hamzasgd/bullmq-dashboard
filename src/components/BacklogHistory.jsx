import { useState, useEffect } from 'react';
import { api } from '../utils/api';
import { formatDuration } from '../utils/dateUtils';

const RANGE_OPTIONS = [
    { hours: 1, bucketMinutes: 1, label: '1h' },
    { hours: 6, bucketMinutes: 5, label: '6h' },
    { hours: 24, bucketMinutes: 15, label: '24h' },
    { hours: 168, bucketMinutes: 60, label: '7d' },
];

const shortTime = (ms, hours) => {
    const d = new Date(ms);
    return hours > 24
        ? d.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' })
        : d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
};

// Backlog and throughput over time, read from the SQLite snapshots the metrics
// sampler writes every minute. Survives reloads, unlike the live event-stream view.
export default function BacklogHistory({ connectionId, queueName = null, compact = false }) {
    const [range, setRange] = useState(compact ? RANGE_OPTIONS[1] : RANGE_OPTIONS[1]);
    const [series, setSeries] = useState(null);
    const [loading, setLoading] = useState(false);

    useEffect(() => {
        let cancelled = false;
        const load = async () => {
            setLoading(true);
            try {
                const result = await api.getHistory(connectionId, {
                    queue: queueName,
                    hours: range.hours,
                    bucketMinutes: range.bucketMinutes,
                });
                if (!cancelled) setSeries(Array.isArray(result?.series) ? result.series : []);
            } catch {
                if (!cancelled) setSeries([]);
            } finally {
                if (!cancelled) setLoading(false);
            }
        };
        load();
        return () => { cancelled = true; };
    }, [connectionId, queueName, range]);

    const peakBacklog = Math.max(1, ...(series || []).map(p => p.backlog));
    const peakRate = Math.max(1, ...(series || []).map(p => Math.max(p.processedPerMin, p.addedPerMin)));

    return (
        <div>
            <div className="flex justify-between items-center mb-2" style={{ flexWrap: 'wrap', gap: '0.5rem' }}>
                <div>
                    <strong style={{ fontSize: compact ? '0.8125rem' : '1rem' }}>
                        {queueName ? 'Backlog history' : 'Backlog history (all queues)'}
                    </strong>
                    {series && series.length > 0 && (
                        <span className="text-xs" style={{ color: 'var(--text-tertiary)', marginLeft: '0.5rem' }}>
                            peak {peakBacklog.toLocaleString()} queued
                        </span>
                    )}
                </div>
                <div className="flex gap-1">
                    {RANGE_OPTIONS.map(opt => (
                        <button
                            key={opt.label}
                            onClick={() => setRange(opt)}
                            className={range.label === opt.label ? 'btn btn-primary btn-small' : 'btn btn-secondary btn-small'}
                            style={{ padding: '0.25rem 0.5rem', fontSize: '0.75rem' }}
                        >
                            {opt.label}
                        </button>
                    ))}
                </div>
            </div>

            {loading && !series ? (
                <div className="flex justify-center" style={{ padding: '1.5rem' }}>
                    <div className="spinner"></div>
                </div>
            ) : !series || series.length === 0 ? (
                <p className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                    No history yet. The sampler records a snapshot every minute, so this fills in over time.
                </p>
            ) : (
                <>
                    {/* Backlog area */}
                    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 2, height: compact ? 70 : 110 }}>
                        {series.map((point) => (
                            <div
                                key={point.at}
                                title={`${shortTime(point.at, range.hours)}\nbacklog ${point.backlog.toLocaleString()} (peak ${point.backlogMax.toLocaleString()})`
                                    + `\nprocessed ${point.processedPerMin}/min\nadded ${point.addedPerMin}/min`
                                    + (point.avgDurationMs !== null ? `\navg ${formatDuration(point.avgDurationMs)}` : '')
                                    + (point.workers !== null ? `\nworkers ${point.workers}` : '')}
                                style={{
                                    flex: 1,
                                    minWidth: 2,
                                    height: `${Math.max(2, (point.backlog / peakBacklog) * 100)}%`,
                                    background: 'var(--tone-note)',
                                    borderRadius: '2px 2px 0 0',
                                }}
                            />
                        ))}
                    </div>

                    {/* Rate strip */}
                    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 2, height: compact ? 34 : 50, marginTop: 4 }}>
                        {series.map((point) => (
                            <div key={point.at} style={{ flex: 1, minWidth: 2, height: '100%', display: 'flex', alignItems: 'flex-end', gap: 1 }}>
                                <div
                                    style={{
                                        flex: 1,
                                        height: `${(point.processedPerMin / peakRate) * 100}%`,
                                        background: 'var(--tone-good)',
                                        borderRadius: '1px 1px 0 0',
                                    }}
                                />
                                <div
                                    style={{
                                        flex: 1,
                                        height: `${(point.addedPerMin / peakRate) * 100}%`,
                                        background: 'var(--tone-info)',
                                        borderRadius: '1px 1px 0 0',
                                    }}
                                />
                            </div>
                        ))}
                    </div>

                    <div className="flex justify-between text-xs mt-1" style={{ color: 'var(--text-tertiary)' }}>
                        <span>{shortTime(series[0].at, range.hours)}</span>
                        <span>
                            <span style={{ color: 'var(--tone-note)' }}>backlog</span>
                            {' · '}<span style={{ color: 'var(--tone-good)' }}>processed/min</span>
                            {' · '}<span style={{ color: 'var(--tone-info)' }}>added/min</span>
                        </span>
                        <span>{shortTime(series[series.length - 1].at, range.hours)}</span>
                    </div>
                </>
            )}
        </div>
    );
}
