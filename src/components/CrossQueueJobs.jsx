import { useState, useEffect, useCallback, useRef } from 'react';
import { RefreshCw, RotateCw, Trash2, AlertTriangle, Eye, EyeOff, Search } from 'lucide-react';
import { api } from '../utils/api';
import { useConfirm } from './ConfirmDialog';
import { useToast } from './Toast';
import JobInspector from './JobInspector';
import { usePermissions } from '../utils/permissions';

// Shows jobs of a given state (active / failed) aggregated across every queue
// in a connection. Each job is tagged with the queue it belongs to.
// Watch interval. Aggregating failed jobs across queues can take several
// seconds on a large connection, so polling faster than this just stacks
// overlapping requests.
const WATCH_INTERVAL_MS = 10000;

export default function CrossQueueJobs({ connectionId, defaultState = 'active' }) {
    const { canOperate } = usePermissions();
    const writable = canOperate(connectionId);
    const [jobs, setJobs] = useState([]);
    const [selectedState, setSelectedState] = useState(defaultState);
    const [loading, setLoading] = useState(false);
    const [isWatching, setIsWatching] = useState(false);
    const [limit, setLimit] = useState(100);
    const [selectedJob, setSelectedJob] = useState(null);
    const inFlight = useRef(false);
    const { confirm } = useConfirm();
    const toast = useToast();

    const loadJobs = useCallback(async (showLoader = false) => {
        if (!connectionId) return;
        // Skip this tick if the previous request hasn't come back yet.
        if (inFlight.current) return;

        inFlight.current = true;
        if (showLoader) setLoading(true);

        try {
            const data = await api.getJobsByState(connectionId, selectedState, limit);
            setJobs(Array.isArray(data) ? data : []);
        } catch (err) {
            console.error('Failed to load jobs:', err);
            toast.error(`Failed to load jobs: ${err.message || 'Unknown error'}`);
            setJobs([]);
        } finally {
            inFlight.current = false;
            setLoading(false);
        }
    }, [connectionId, selectedState, limit]);

    // Clear stale rows immediately when the state/limit changes so the table
    // doesn't flash the previous view's jobs under the new header.
    useEffect(() => {
        setJobs([]);
    }, [selectedState, limit]);

    useEffect(() => {
        if (!connectionId) return;
        loadJobs(true);

        if (isWatching) {
            const interval = setInterval(() => loadJobs(false), WATCH_INTERVAL_MS);
            return () => clearInterval(interval);
        }
    }, [connectionId, loadJobs, isWatching]);

    const handleRetry = async (job) => {
        try {
            await api.retryJob(connectionId, job.queueName, job.id);
            toast.success('Job queued for retry');
            loadJobs();
        } catch (err) {
            toast.error(err.message || 'Failed to retry job');
        }
    };

    const handleRemove = async (job) => {
        const confirmed = await confirm({
            title: 'Remove Job',
            message: `Remove job ${job.id} from "${job.queueName}"?`,
            confirmText: 'Remove',
            cancelText: 'Cancel',
            type: 'danger'
        });
        if (!confirmed) return;

        try {
            await api.removeJob(connectionId, job.queueName, job.id);
            toast.success('Job removed');
            loadJobs();
        } catch (err) {
            toast.error(err.message || 'Failed to remove job');
        }
    };

    const formatDate = (timestamp) => {
        if (!timestamp) return 'N/A';
        const date = new Date(timestamp);
        if (isNaN(date.getTime())) return 'N/A';

        const settings = JSON.parse(localStorage.getItem('appSettings') || '{}');
        const timezone = settings.timezone || 'local';

        if (timezone === 'UTC') {
            return date.toISOString().replace('T', ' ').substring(0, 19) + ' UTC';
        }
        return date.toLocaleString(undefined, {
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
        });
    };

    const getShopDomain = (job) => job.data?.shopDomain || job.data?.shop || null;

    return (
        <div className="card">
            {/* Controls */}
            <div style={{
                display: 'flex',
                gap: '0.75rem',
                marginBottom: '1.5rem',
                flexWrap: 'wrap',
                alignItems: 'center'
            }}>
                <div className="flex gap-2">
                    {['active', 'failed'].map((state) => (
                        <button
                            key={state}
                            onClick={() => setSelectedState(state)}
                            className={selectedState === state ? 'btn btn-primary btn-small' : 'btn btn-secondary btn-small'}
                        >
                            <span style={{ textTransform: 'capitalize' }}>{state}</span>
                        </button>
                    ))}
                </div>

                <select
                    value={limit}
                    onChange={(e) => setLimit(parseInt(e.target.value))}
                    style={{
                        padding: '0.75rem 1rem',
                        borderRadius: '8px',
                        border: '1px solid var(--border-color)',
                        background: 'var(--bg-tertiary)',
                        color: 'var(--text-primary)',
                        fontSize: '0.875rem',
                        cursor: 'pointer'
                    }}
                >
                    <option value={50}>Latest 50</option>
                    <option value={100}>Latest 100</option>
                    <option value={250}>Latest 250</option>
                    <option value={500}>Latest 500</option>
                </select>

                <div style={{ flex: 1 }} />

                <button
                    onClick={() => setIsWatching(!isWatching)}
                    className={isWatching ? 'btn btn-primary' : 'btn btn-secondary'}
                    title={isWatching ? 'Stop auto-refresh' : `Enable auto-refresh (every ${WATCH_INTERVAL_MS / 1000}s)`}
                    style={{ padding: '0.75rem 1rem', display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.875rem' }}
                >
                    {isWatching ? <Eye size={16} /> : <EyeOff size={16} />}
                    {isWatching ? 'Watching' : 'Watch'}
                </button>

                <button
                    onClick={() => loadJobs(true)}
                    className="btn btn-secondary"
                    title="Refresh"
                    disabled={loading}
                    style={{ padding: '0.75rem 1rem', display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.875rem' }}
                >
                    <RefreshCw size={16} style={{ animation: loading ? 'spin 1s linear infinite' : 'none' }} />
                </button>
            </div>

            <div className="flex justify-between items-center mb-3">
                <h4 style={{ textTransform: 'capitalize' }}>{selectedState} jobs across all queues</h4>
                <span className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
                    {jobs.length} shown
                </span>
            </div>

            {loading ? (
                <div className="flex justify-center" style={{ padding: '2rem' }}>
                    <div className="spinner"></div>
                </div>
            ) : jobs.length === 0 ? (
                <div className="text-center" style={{ padding: '2rem', color: 'var(--text-tertiary)' }}>
                    No {selectedState} jobs found across any queue
                </div>
            ) : (
                <div className="table-container">
                    <table>
                        <thead>
                            <tr>
                                <th>Queue</th>
                                <th>ID</th>
                                <th>Shop</th>
                                <th>Name</th>
                                <th>Attempts</th>
                                {selectedState === 'failed' && <th>Reason</th>}
                                <th>Timestamp</th>
                                <th>Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            {jobs.map((job) => {
                                const shop = getShopDomain(job);
                                return (
                                    <tr key={`${job.queueName}:${job.id}`}>
                                        <td>
                                            <span className="badge badge-primary" style={{ fontSize: '0.8125rem' }}>
                                                {job.queueName}
                                            </span>
                                        </td>
                                        <td><code>{job.id}</code></td>
                                        <td>
                                            {shop ? (
                                                <span className="badge badge-info" style={{ fontSize: '0.8125rem' }}>{shop}</span>
                                            ) : (
                                                <span style={{ color: 'var(--text-tertiary)' }}>-</span>
                                            )}
                                        </td>
                                        <td>{job.name || 'N/A'}</td>
                                        <td>{job.attemptsMade || 0}</td>
                                        {selectedState === 'failed' && (
                                            <td className="text-xs" style={{ maxWidth: '320px' }}>
                                                {job.failedReason ? (
                                                    <button
                                                        onClick={() => setSelectedJob(job)}
                                                        title="Click to view full error"
                                                        style={{
                                                            background: 'none',
                                                            border: 'none',
                                                            padding: 0,
                                                            textAlign: 'left',
                                                            color: 'var(--accent-error)',
                                                            cursor: 'pointer',
                                                            display: 'block',
                                                            maxWidth: '320px',
                                                            whiteSpace: 'nowrap',
                                                            overflow: 'hidden',
                                                            textOverflow: 'ellipsis',
                                                            textDecoration: 'underline dotted'
                                                        }}
                                                    >
                                                        {job.failedReason}
                                                    </button>
                                                ) : (
                                                    <span style={{ color: 'var(--text-tertiary)' }}>-</span>
                                                )}
                                            </td>
                                        )}
                                        <td className="text-xs">{formatDate(job.timestamp)}</td>
                                        <td>
                                            <div className="flex gap-1">
                                                <button
                                                    onClick={() => setSelectedJob(job)}
                                                    className="btn btn-secondary btn-small"
                                                    title="Inspect job"
                                                >
                                                    <Search size={16} />
                                                </button>
                                                {writable && selectedState === 'failed' && (
                                                    <button
                                                        onClick={() => handleRetry(job)}
                                                        className="btn btn-success btn-small"
                                                        title="Retry job"
                                                    >
                                                        <RotateCw size={16} />
                                                    </button>
                                                )}
                                                {writable && <button
                                                    onClick={() => handleRemove(job)}
                                                    className="btn btn-danger btn-small"
                                                    title="Remove job"
                                                >
                                                    <Trash2 size={16} />
                                                </button>}
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}

            {selectedState === 'active' && (
                <p className="text-xs mt-3" style={{ color: 'var(--text-tertiary)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <AlertTriangle size={14} /> Active jobs are being processed right now, so this view changes quickly. Enable Watch for live updates.
                </p>
            )}

            {selectedJob && (
                <JobInspector
                    connectionId={connectionId}
                    queueName={selectedJob.queueName}
                    jobId={selectedJob.id}
                    onClose={() => setSelectedJob(null)}
                    onChanged={() => loadJobs()}
                />
            )}
        </div>
    );
}
