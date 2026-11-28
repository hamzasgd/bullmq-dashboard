import { useState, useEffect, useCallback } from 'react';
import { RefreshCw, Table } from 'lucide-react';
import { api } from '../utils/api';
import MetricChart from './MetricChart';
import { formatDuration } from '../utils/dateUtils';

// One queue's history from the sampler: per-minute samples up to 7 days,
// hourly rollups beyond. Separate small charts, one unit each.
const RANGES = [
    [1, '1h'], [6, '6h'], [24, '24h'], [168, '7d'], [720, '30d'], [2160, '90d'],
];

const num = (v) => (v >= 1000 ? `${Math.round(v / 100) / 10}k` : String(Math.round(v * 10) / 10));
const ms = (v) => (v === 0 ? '0' : formatDuration(v));
const pct = (v) => `${Math.round(v * 10) / 10}%`;

export default function QueueMetrics({ connectionId, queueName }) {
    const [hours, setHours] = useState(24);
    const [data, setData] = useState(null);
    const [error, setError] = useState(null);
    const [loading, setLoading] = useState(false);
    const [showTable, setShowTable] = useState(false);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            setData(await api.getQueueMetrics(connectionId, queueName, hours));
        } catch (err) {
            setError(err.message);
        } finally {
            setLoading(false);
        }
    }, [connectionId, queueName, hours]);

    useEffect(() => { load(); }, [load]);

    const chartProps = data ? { points: data.points, from: data.from, to: data.to } : null;
    return (
        <>
            <div className="flex gap-2 mb-3" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
                <h4 className="text-sm" style={{ margin: 0 }}>History</h4>
                {RANGES.map(([h, label]) => (
                    <button key={h} type="button" className={hours === h ? 'btn btn-primary btn-small' : 'btn btn-secondary btn-small'} onClick={() => setHours(h)}>{label}</button>
                ))}
                <button type="button" className="btn btn-secondary btn-small" onClick={() => setShowTable(!showTable)}><Table size={14} /> {showTable ? 'Charts' : 'Table'}</button>
                <button type="button" className="btn btn-secondary btn-small" style={{ marginLeft: 'auto' }} disabled={loading} onClick={load}>
                    <RefreshCw size={14} /> {loading ? 'Loading…' : 'Refresh'}
                </button>
            </div>
            {error && <div className="alert alert-error">{error}</div>}
            {data && (
                <p className="text-xs mb-3" style={{ color: 'var(--text-tertiary)' }}>
                    {data.source === 'hourly'
                        ? 'From hourly rollups (p95 values are the worst minute of each hour).'
                        : 'From per-minute samples.'}
                    {' '}Each point covers {formatDuration(data.bucketMs)}. Minutes when the queue was idle are not sampled.
                </p>
            )}
            {data && !showTable && (
                <div className="grid grid-2 gap-3">
                    <MetricChart title="Backlog (jobs)" {...chartProps} format={num}
                        series={[{ key: 'backlog', label: 'average' }, { key: 'backlogMax', label: 'peak' }]} />
                    <MetricChart title="Throughput (jobs/min)" {...chartProps} format={num}
                        series={[{ key: 'processedPerMin', label: 'processed' }, { key: 'addedPerMin', label: 'added' }]} />
                    <MetricChart title="Failure rate" {...chartProps} format={pct}
                        series={[{ key: 'failureRatePct', label: 'failed / processed' }]} />
                    <MetricChart title="p95 timings" {...chartProps} format={ms}
                        series={[{ key: 'waitP95Ms', label: 'wait before start' }, { key: 'durationP95Ms', label: 'processing' }]} />
                    <MetricChart title="Connected workers (lowest)" {...chartProps} format={num}
                        series={[{ key: 'workersMin', label: 'workers' }]} />
                </div>
            )}
            {data && showTable && (
                <div style={{ maxHeight: '420px', overflow: 'auto' }}>
                    <table style={{ width: '100%', fontSize: '0.85rem', borderCollapse: 'collapse' }}>
                        <thead>
                            <tr>{['Time', 'Backlog', 'Peak', 'Processed/min', 'Added/min', 'Failure rate', 'p95 wait', 'p95 processing', 'Workers'].map((h) => (
                                <th key={h} style={{ textAlign: 'left', padding: '0.35rem 0.5rem', borderBottom: '1px solid var(--border-color)' }}>{h}</th>
                            ))}</tr>
                        </thead>
                        <tbody>
                            {[...data.points].reverse().map((p) => (
                                <tr key={p.at}>
                                    {[new Date(p.at).toLocaleString(), p.backlog, p.backlogMax, p.processedPerMin, p.addedPerMin,
                                        p.failureRatePct === null ? '—' : pct(p.failureRatePct),
                                        p.waitP95Ms === null ? '—' : ms(p.waitP95Ms), p.durationP95Ms === null ? '—' : ms(p.durationP95Ms),
                                        p.workersMin ?? '—'].map((v, i) => (
                                        <td key={i} style={{ padding: '0.3rem 0.5rem', borderBottom: '1px solid var(--border-color)' }}>{v}</td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </>
    );
}
