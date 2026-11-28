import { useState } from 'react';
import { Search, X, Copy, ArrowRight } from 'lucide-react';
import { api } from '../utils/api';
import { useToast } from './Toast';
import { formatTimestamp } from '../utils/dateUtils';
import JobInspector from './JobInspector';

const STATE_BADGE = {
    completed: 'badge-success',
    failed: 'badge-error',
    active: 'badge-warning',
    waiting: 'badge-info',
    delayed: 'badge-primary',
    paused: 'badge-warning',
    prioritized: 'badge-info',
};

// Exact-id lookup across every queue. Unlike search, this is a direct key check
// (bull:<queue>:<id>), so it stays instant on queues with tens of thousands of jobs.
export default function JobFinder({ connectionId, onOpenQueue }) {
    const [jobId, setJobId] = useState('');
    const [result, setResult] = useState(null);
    const [loading, setLoading] = useState(false);
    const [inspecting, setInspecting] = useState(null);
    const toast = useToast();

    const search = async (e) => {
        e?.preventDefault();
        const trimmed = jobId.trim();
        if (!trimmed) return;

        setLoading(true);
        try {
            const data = await api.findJob(connectionId, trimmed);
            setResult(data);
            if (data.matches.length === 0) {
                toast.info(`No job with id "${trimmed}" in ${data.searchedQueues} queue(s)`);
            }
        } catch (err) {
            toast.error(err.message || 'Lookup failed');
            setResult(null);
        } finally {
            setLoading(false);
        }
    };

    const clear = () => {
        setJobId('');
        setResult(null);
    };

    return (
        <div className="card mb-4">
            <form onSubmit={search} className="flex gap-2 items-center" style={{ flexWrap: 'wrap' }}>
                <div style={{ position: 'relative', flex: 1, minWidth: '240px' }}>
                    <Search
                        size={16}
                        style={{ position: 'absolute', left: '0.75rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-tertiary)' }}
                    />
                    <input
                        type="text"
                        value={jobId}
                        onChange={(e) => setJobId(e.target.value)}
                        placeholder="Find a job by exact ID across all queues"
                        aria-label="Job ID"
                        style={{
                            width: '100%',
                            padding: '0.75rem 0.75rem 0.75rem 2.25rem',
                            borderRadius: '8px',
                            border: '1px solid var(--border-color)',
                            background: 'var(--bg-tertiary)',
                            color: 'var(--text-primary)',
                            fontSize: '0.875rem',
                        }}
                    />
                </div>

                <button type="submit" className="btn btn-primary" disabled={loading || !jobId.trim()}>
                    {loading ? 'Searching...' : 'Find'}
                </button>

                {result && (
                    <button type="button" onClick={clear} className="btn btn-secondary" title="Clear">
                        <X size={16} />
                    </button>
                )}
            </form>

            {result && result.matches.length > 0 && (
                <div style={{ marginTop: '1rem' }}>
                    {result.matches.map((match) => (
                        <div
                            key={`${match.queueName}-${match.id}`}
                            style={{
                                border: '1px solid var(--border-color)',
                                borderRadius: '8px',
                                padding: '0.75rem',
                                background: 'var(--bg-tertiary)',
                                marginBottom: '0.5rem',
                            }}
                        >
                            <div className="flex items-center gap-2 mb-2" style={{ flexWrap: 'wrap' }}>
                                <span className={`badge ${STATE_BADGE[match.state] || 'badge-primary'}`}>
                                    {match.state}
                                </span>
                                <strong style={{ fontSize: '0.875rem' }}>{match.queueName}</strong>
                                <code className="text-xs" style={{ color: 'var(--text-secondary)', wordBreak: 'break-all' }}>
                                    {match.id}
                                </code>
                                <button
                                    onClick={() => {
                                        navigator.clipboard.writeText(match.id);
                                        toast.success('Job ID copied');
                                    }}
                                    className="btn btn-secondary btn-small"
                                    title="Copy job ID"
                                    style={{ padding: '0.25rem 0.4rem' }}
                                >
                                    <Copy size={12} />
                                </button>
                                {!match.error && (
                                    <button
                                        onClick={() => setInspecting({ queueName: match.queueName, id: match.id })}
                                        className="btn btn-secondary btn-small"
                                        style={{ marginLeft: onOpenQueue ? 'auto' : undefined }}
                                    >
                                        <Search size={12} /> Inspect
                                    </button>
                                )}
                                {onOpenQueue && (
                                    <button
                                        onClick={() => onOpenQueue(match.queueName)}
                                        className="btn btn-secondary btn-small"
                                        style={{ marginLeft: match.error ? 'auto' : undefined }}
                                    >
                                        Open queue <ArrowRight size={12} />
                                    </button>
                                )}
                            </div>

                            {match.error ? (
                                <p className="text-xs" style={{ color: 'var(--tone-bad)' }}>{match.error}</p>
                            ) : (
                                <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                                    <div>
                                        {match.name && <>name: {match.name} · </>}
                                        attempts: {match.attemptsMade}
                                        {match.delay > 0 && <> · delay: {match.delay}ms</>}
                                    </div>
                                    <div>
                                        created: {formatTimestamp(match.timestamp)}
                                        {match.processedOn && <> · started: {formatTimestamp(match.processedOn)}</>}
                                        {match.finishedOn && <> · finished: {formatTimestamp(match.finishedOn)}</>}
                                    </div>
                                    {match.failedReason && (
                                        <div style={{ color: 'var(--tone-bad)', marginTop: '0.25rem', wordBreak: 'break-word' }}>
                                            {match.failedReason}
                                        </div>
                                    )}
                                    <details style={{ marginTop: '0.5rem' }}>
                                        <summary style={{ cursor: 'pointer' }}>Job data</summary>
                                        <pre
                                            style={{
                                                marginTop: '0.5rem',
                                                maxHeight: '220px',
                                                overflow: 'auto',
                                                background: 'var(--bg-secondary)',
                                                padding: '0.5rem',
                                                borderRadius: '6px',
                                                fontSize: '0.8125rem',
                                            }}
                                        >
                                            {JSON.stringify(match.data, null, 2)}
                                        </pre>
                                    </details>
                                </div>
                            )}
                        </div>
                    ))}
                </div>
            )}

            {result && result.matches.length === 0 && (
                <p className="text-xs mt-2" style={{ color: 'var(--text-tertiary)' }}>
                    Not found in any of {result.searchedQueues} queue(s). The job may have been removed on
                    completion, or the id may belong to a different connection.
                </p>
            )}
            {inspecting && (
                <JobInspector
                    connectionId={connectionId}
                    queueName={inspecting.queueName}
                    jobId={inspecting.id}
                    onClose={() => setInspecting(null)}
                />
            )}
        </div>
    );
}
