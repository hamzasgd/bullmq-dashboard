import { useState, useEffect, useCallback } from 'react';
import { Search, ArrowUp, Trash2, RotateCw, ChevronLeft, ChevronRight, Eye, EyeOff, RefreshCw } from 'lucide-react';
import { api } from '../utils/api';
import { useConfirm } from './ConfirmDialog';
import { useToast } from './Toast';
import FailureTriage from './FailureTriage';
import JobInspector from './JobInspector';
import { usePermissions } from '../utils/permissions';
import JobColumnsPicker from './JobColumnsPicker';
import { readPath, cellText, columnLabel } from '../utils/jobColumns';

export default function JobList({ connectionId, queueName, onJobAction, refreshKey = 0, counts = null, initialState = 'waiting', onProfileChange }) {
    const { canOperate, isAdmin } = usePermissions();
    const writable = canOperate(connectionId);
    const [jobs, setJobs] = useState([]);
    const [selectedState, setSelectedState] = useState(initialState);
    const [inspectJobId, setInspectJobId] = useState(null);
    const [loading, setLoading] = useState(false);
    const [initialLoad, setInitialLoad] = useState(true);
    const [page, setPage] = useState(0);
    const [search, setSearch] = useState('');
    const [debouncedSearch, setDebouncedSearch] = useState('');
    const [dateFilter, setDateFilter] = useState('all'); // all, today, yesterday, last7days
    const [isWatching, setIsWatching] = useState(false); // Auto-refresh toggle
    // Bumped after single-job actions so the failure grouping re-reads Redis
    const [failureRefreshKey, setFailureRefreshKey] = useState(0);
    const pageSize = 25;
    // The queue's profile: holds the job-data fields picked as extra columns.
    const [profile, setProfile] = useState(null);
    const columns = profile?.columns || [];
    const { confirm } = useConfirm();
    const toast = useToast();

    useEffect(() => {
        let alive = true;
        setProfile(null);
        if (!connectionId || !queueName) return undefined;
        api.getQueueProfile(connectionId, queueName)
            .then((result) => { if (alive) setProfile(result.profile); })
            .catch(() => { /* the list still works without extra columns */ });
        return () => { alive = false; };
    }, [connectionId, queueName]);

    const saveColumns = async (next) => {
        const result = await api.patchQueueProfile(connectionId, queueName, { columns: next });
        setProfile(result.profile);
        onProfileChange?.();
        toast.success(next.length ? 'Columns saved' : 'Columns removed');
    };

    // Debounce search
    useEffect(() => {
        const timer = setTimeout(() => {
            setDebouncedSearch(search);
            setPage(0);
        }, 500);
        return () => clearTimeout(timer);
    }, [search]);

    const loadJobs = useCallback(async (showLoader = false) => {
        if (!connectionId || !queueName) return;

        if (showLoader) {
            setLoading(true);
        }

        try {
            const start = page * pageSize;
            const end = start + pageSize - 1;

            const data = await api.getJobs(connectionId, queueName, selectedState, start, end, debouncedSearch);
            console.log(`[JobList] Received ${data?.length || 0} jobs`);

            setJobs(Array.isArray(data) ? data : []);
            setInitialLoad(false);
        } catch (err) {
            console.error('Failed to load jobs:', err);
            toast.error(`Failed to load jobs: ${err.message || 'Unknown error'}`);
            setJobs([]);
        } finally {
            // Always clear loading state, even on error
            setLoading(false);
        }
    }, [connectionId, queueName, selectedState, page, debouncedSearch]);

    useEffect(() => {
        if (connectionId && queueName) {
            // Show loader on initial load or when user changes filters
            loadJobs(true);

            // Only set up polling if watch mode is enabled
            if (isWatching) {
                const interval = setInterval(() => loadJobs(false), 3000); // Background refresh without loader
                return () => clearInterval(interval);
            }
        }
        // refreshKey: bumped by the parent after queue-level actions (clean,
        // empty, pause) so the table drops jobs that no longer exist.
    }, [connectionId, queueName, loadJobs, isWatching, refreshKey]);

    // Filter jobs by date range (backend returns newest first)
    const getFilteredJobs = useCallback(() => {
        if (dateFilter === 'all') {
            return jobs;
        }

        const now = new Date();
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

        return jobs.filter(job => {
            const jobDate = new Date(job.timestamp);

            switch (dateFilter) {
                case 'today':
                    return jobDate >= today;
                case 'yesterday':
                    const yesterday = new Date(today);
                    yesterday.setDate(yesterday.getDate() - 1);
                    return jobDate >= yesterday && jobDate < today;
                case 'last7days':
                    const last7days = new Date(today);
                    last7days.setDate(last7days.getDate() - 7);
                    return jobDate >= last7days;
                default:
                    return true;
            }
        });
    }, [jobs, dateFilter]);

    const filteredJobs = getFilteredJobs();

    const handleJobClick = (jobId) => setInspectJobId(jobId);

    const handleRetry = async (jobId) => {
        try {
            await api.retryJob(connectionId, queueName, jobId);
            toast.success('Job queued for retry');
            loadJobs();
            setFailureRefreshKey(k => k + 1);
            onJobAction?.();
        } catch (err) {
            toast.error(err.message || 'Failed to retry job');
        }
    };

    const handleRemove = async (jobId) => {
        const confirmed = await confirm({
            title: 'Remove Job',
            message: 'Are you sure you want to remove this job?',
            confirmText: 'Remove',
            cancelText: 'Cancel',
            type: 'danger'
        });

        if (!confirmed) return;

        try {
            await api.removeJob(connectionId, queueName, jobId);
            toast.success('Job removed');
            loadJobs();
            setFailureRefreshKey(k => k + 1);
            onJobAction?.();
        } catch (err) {
            toast.error(err.message || 'Failed to remove job');
        }
    };

    const handlePromote = async (jobId) => {
        try {
            await api.promoteJob(connectionId, queueName, jobId);
            toast.success('Job promoted');
            loadJobs();
            onJobAction?.();
        } catch (err) {
            toast.error(err.message || 'Failed to promote job');
        }
    };

    const formatDate = (timestamp) => {
        if (!timestamp) return 'N/A';

        const date = new Date(timestamp);
        if (isNaN(date.getTime())) return 'N/A';

        // Get timezone setting from localStorage
        const settings = JSON.parse(localStorage.getItem('appSettings') || '{}');
        const timezone = settings.timezone || 'local';

        // Debug: Log first 3 timestamps
        if (!window._tsCount) window._tsCount = 0;
        if (window._tsCount < 3) {
            console.log(`[formatDate #${window._tsCount}]`, {
                raw: timestamp,
                type: typeof timestamp,
                utc: date.toISOString(),
                local: date.toLocaleString(),
                timezone: timezone
            });
            window._tsCount++;
        }

        // If UTC is selected, show in UTC
        if (timezone === 'UTC') {
            return date.toISOString().replace('T', ' ').substring(0, 19) + ' UTC';
        }

        // Otherwise use local timezone with proper formatting
        return date.toLocaleString(undefined, {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false
        });
    };

    return (
        <div className="card mb-4">
            {/* Search and Filters Bar */}
            <div style={{
                display: 'flex',
                gap: '0.75rem',
                marginBottom: '1.5rem',
                flexWrap: 'wrap',
                alignItems: 'center'
            }}>
                {/* Search Input */}
                <input
                    type="text"
                    placeholder="Search jobs..."
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    style={{
                        padding: '0.75rem 1rem',
                        borderRadius: '8px',
                        border: '1px solid var(--border-color)',
                        background: 'var(--bg-tertiary)',
                        color: 'var(--text-primary)',
                        fontSize: '0.875rem',
                        flex: '1 1 250px',
                        minWidth: '200px',
                        transition: 'all 0.2s'
                    }}
                    onFocus={(e) => e.target.style.borderColor = 'var(--accent-primary)'}
                    onBlur={(e) => e.target.style.borderColor = 'var(--border-color)'}
                />

                {/* Date Filter */}
                <select
                    value={dateFilter}
                    onChange={(e) => setDateFilter(e.target.value)}
                    style={{
                        padding: '0.75rem 1rem',
                        borderRadius: '8px',
                        border: '1px solid var(--border-color)',
                        background: 'var(--bg-tertiary)',
                        color: 'var(--text-primary)',
                        fontSize: '0.875rem',
                        cursor: 'pointer',
                        flex: '0 0 auto'
                    }}
                >
                    <option value="all">All Time</option>
                    <option value="today">Today</option>
                    <option value="yesterday">Yesterday</option>
                    <option value="last7days">Last 7 Days</option>
                </select>

                {/* Watch Toggle */}
                <button
                    onClick={() => setIsWatching(!isWatching)}
                    className={isWatching ? 'btn btn-primary' : 'btn btn-secondary'}
                    title={isWatching ? 'Stop auto-refresh' : 'Enable auto-refresh (every 3s)'}
                    style={{
                        padding: '0.75rem 1rem',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '0.5rem',
                        fontSize: '0.875rem',
                        whiteSpace: 'nowrap',
                        flex: '0 0 auto'
                    }}
                >
                    {isWatching ? <Eye size={16} /> : <EyeOff size={16} />}
                    {isWatching ? 'Watching' : 'Watch'}
                </button>

                {/* Manual Refresh */}
                <button
                    onClick={() => loadJobs(true)}
                    className="btn btn-secondary"
                    title="Refresh jobs"
                    disabled={loading}
                    style={{
                        padding: '0.75rem 1rem',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '0.5rem',
                        fontSize: '0.875rem',
                        flex: '0 0 auto'
                    }}
                >
                    <RefreshCw size={16} style={{ animation: loading ? 'spin 1s linear infinite' : 'none' }} />
                </button>
            </div>

            {/* Header with State Filters */}
            <div className="flex justify-between items-center mb-3">
                <h4>Jobs</h4>
                <div className="flex gap-2">
                    {['failed', 'waiting', 'active', 'delayed', 'completed'].map((state) => (
                        <button
                            key={state}
                            onClick={() => {
                                setSelectedState(state);
                                setPage(0);
                            }}
                            aria-pressed={selectedState === state}
                            className={selectedState === state ? 'btn btn-primary btn-small' : 'btn btn-secondary btn-small'}
                        >
                            <span style={{ textTransform: 'capitalize' }}>{state}</span>
                            {counts && (
                                <span className="segmented-count" style={{ color: state === 'failed' && counts.failed > 0 && selectedState !== state ? 'var(--tone-bad)' : undefined }}>
                                    {(counts[state] || 0).toLocaleString()}
                                </span>
                            )}
                        </button>
                    ))}
                </div>
            </div>

            {/* Root-cause grouping and bulk actions, failed jobs only */}
            {selectedState === 'failed' && (
                <FailureTriage
                    key={`${connectionId}-${queueName}-${failureRefreshKey}`}
                    connectionId={connectionId}
                    queueName={queueName}
                    onChange={() => {
                        loadJobs(true);
                        onJobAction?.();
                    }}
                />
            )}

            {profile && (
                <JobColumnsPicker columns={columns} jobs={jobs} canEdit={isAdmin} onSave={saveColumns} />
            )}

            {filteredJobs.length === 0 && !loading ? (
                <div className="text-center" style={{ padding: '2rem', color: 'var(--text-tertiary)' }}>
                    No {selectedState} jobs matching filters
                </div>
            ) : (
                <>
                    <div className="table-container">
                        <table>
                            <thead>
                                <tr>
                                    <th>ID</th>
                                    {columns.map((path) => <th key={path} title={path}>{columnLabel(path)}</th>)}
                                    <th>Name</th>
                                    <th>Progress</th>
                                    <th>Attempts</th>
                                    <th>Timestamp</th>
                                    <th>Actions</th>
                                </tr>
                            </thead>
                            <tbody>
                                {loading ? (
                                    // Skeleton loader rows
                                    Array.from({ length: 5 }).map((_, idx) => (
                                        <tr key={`skeleton - ${idx} `}>
                                            <td>
                                                <div style={{
                                                    height: '1rem',
                                                    background: 'var(--bg-tertiary)',
                                                    borderRadius: '4px',
                                                    animation: 'pulse 1.5s ease-in-out infinite',
                                                    width: '60px'
                                                }} />
                                            </td>
                                            {columns.map((path) => (
                                            <td key={path}>
                                                <div style={{
                                                    height: '1rem',
                                                    background: 'var(--bg-tertiary)',
                                                    borderRadius: '4px',
                                                    animation: 'pulse 1.5s ease-in-out infinite',
                                                    animationDelay: '0.1s',
                                                    width: '80px'
                                                }} />
                                            </td>
                                            ))}
                                            <td>
                                                <div style={{
                                                    height: '1rem',
                                                    background: 'var(--bg-tertiary)',
                                                    borderRadius: '4px',
                                                    animation: 'pulse 1.5s ease-in-out infinite',
                                                    animationDelay: '0.2s',
                                                    width: '120px'
                                                }} />
                                            </td>
                                            <td>
                                                <div style={{
                                                    height: '1rem',
                                                    background: 'var(--bg-tertiary)',
                                                    borderRadius: '4px',
                                                    animation: 'pulse 1.5s ease-in-out infinite',
                                                    animationDelay: '0.3s',
                                                    width: '100px'
                                                }} />
                                            </td>
                                            <td>
                                                <div style={{
                                                    height: '1rem',
                                                    background: 'var(--bg-tertiary)',
                                                    borderRadius: '4px',
                                                    animation: 'pulse 1.5s ease-in-out infinite',
                                                    animationDelay: '0.4s',
                                                    width: '40px'
                                                }} />
                                            </td>
                                            <td>
                                                <div style={{
                                                    height: '1rem',
                                                    background: 'var(--bg-tertiary)',
                                                    borderRadius: '4px',
                                                    animation: 'pulse 1.5s ease-in-out infinite',
                                                    animationDelay: '0.5s',
                                                    width: '140px'
                                                }} />
                                            </td>
                                            <td>
                                                <div style={{
                                                    height: '1rem',
                                                    background: 'var(--bg-tertiary)',
                                                    borderRadius: '4px',
                                                    animation: 'pulse 1.5s ease-in-out infinite',
                                                    animationDelay: '0.6s',
                                                    width: '80px'
                                                }} />
                                            </td>
                                        </tr>
                                    ))
                                ) : (
                                    filteredJobs.map((job) => {
                                        const displayProgress = (selectedState === 'completed' && (!job.progress || job.progress === 0))
                                            ? 100
                                            : job.progress;

                                        return (
                                            <tr key={job.id}>
                                                <td>
                                                    <code
                                                        style={{ cursor: 'pointer', color: 'var(--accent-primary)' }}
                                                        onClick={() => handleJobClick(job.id)}
                                                    >
                                                        {job.id}
                                                    </code>
                                                </td>
                                                {columns.map((path) => {
                                                    const text = cellText(readPath(job.data, path));
                                                    return (
                                                        <td key={path}>
                                                            {text !== null
                                                                ? <span className="badge badge-info" style={{ fontSize: '0.8125rem' }}>{text}</span>
                                                                : <span style={{ color: 'var(--text-tertiary)' }}>-</span>}
                                                        </td>
                                                    );
                                                })}
                                                <td>{job.name || 'N/A'}</td>
                                                <td>
                                                    {typeof displayProgress === 'number' ? (
                                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                                            <div style={{
                                                                flex: 1,
                                                                height: '0.5rem',
                                                                background: 'var(--bg-tertiary)',
                                                                borderRadius: '9999px',
                                                                overflow: 'hidden'
                                                            }}>
                                                                <div style={{
                                                                    width: `${displayProgress}% `,
                                                                    height: '100%',
                                                                    background: 'var(--gradient-success)',
                                                                    transition: 'width 0.3s'
                                                                }} />
                                                            </div>
                                                            <span className="text-xs">{displayProgress}%</span>
                                                        </div>
                                                    ) : (
                                                        <span className="text-xs" style={{ color: 'var(--text-tertiary)' }}>N/A</span>
                                                    )}
                                                </td>
                                                <td>{job.attemptsMade || 0}</td>
                                                <td className="text-xs">{formatDate(job.timestamp)}</td>
                                                <td>
                                                    {writable && <div className="flex gap-1">
                                                        {selectedState === 'failed' && (
                                                            <button
                                                                onClick={() => handleRetry(job.id)}
                                                                className="btn btn-success btn-small"
                                                                title="Retry job"
                                                                style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}
                                                            >
                                                                <RotateCw size={16} />
                                                            </button>
                                                        )}
                                                        {selectedState === 'delayed' && (
                                                            <button
                                                                onClick={() => handlePromote(job.id)}
                                                                className="btn btn-primary btn-small"
                                                                title="Promote job"
                                                            >
                                                                <ArrowUp size={16} />
                                                            </button>
                                                        )}
                                                        <button
                                                            onClick={() => handleRemove(job.id)}
                                                            className="btn btn-danger btn-small"
                                                            title="Remove job"
                                                        >
                                                            <Trash2 size={16} />
                                                        </button>
                                                    </div>}
                                                </td>
                                            </tr>
                                        );
                                    })
                                )}
                            </tbody>
                        </table>
                    </div>

                    {/* Pagination */}
                    <div className="flex justify-between items-center mt-3">
                        <button
                            onClick={() => setPage(Math.max(0, page - 1))}
                            disabled={page === 0}
                            className="btn btn-secondary btn-small"
                        >
                            <ChevronLeft size={16} /> Previous
                        </button>
                        <span className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
                            Page {page + 1}
                        </span>
                        <button
                            onClick={() => setPage(page + 1)}
                            disabled={filteredJobs.length < pageSize}
                            className="btn btn-secondary btn-small"
                        >
                            Next <ChevronRight size={16} />
                        </button>
                    </div>
                </>
            )}

            {inspectJobId && (
                <JobInspector
                    connectionId={connectionId}
                    queueName={queueName}
                    jobId={inspectJobId}
                    onClose={() => setInspectJobId(null)}
                    onChanged={() => {
                        loadJobs();
                        setFailureRefreshKey(k => k + 1);
                        onJobAction?.();
                    }}
                />
            )}
        </div>
    );
}
