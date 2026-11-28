import { useState, useEffect, useMemo } from 'react';
import { api } from '../utils/api';
import { useConfirm } from './ConfirmDialog';
import { useToast } from './Toast';
import JobList from './JobList';
import JobHistoryPanel from './JobHistoryPanel';
import QueueDebug from './QueueDebug';
import QueueBoard from './QueueBoard';
import Verdict from './Verdict';
import { buildRows, buildVerdict } from '../utils/board';
import { useLook } from '../utils/look';
import CountTiles from './CountTiles';
import { usePermissions, AccessNotice } from '../utils/permissions';
import RedisStats from './RedisStats';
import AlertSettings from './AlertSettings';
import { Pause, Play, Trash2, AlertTriangle, Sparkles, ChevronLeft, ChevronRight } from 'lucide-react';

// Shown when a queue was created by a library/version whose key layout this
// dashboard doesn't fully read (server: discovery.js versionInfo). Unknown
// (no meta.version) shows nothing: plenty of healthy queues predate it.
function VersionWarning({ stats, compact = false }) {
    if (!stats || stats.supported !== false) return null;
    const text = `${stats.version}: some counts or fields may be missing in this dashboard.`;
    return (
        <span
            className="badge badge-warning"
            title={text}
            style={{ display: 'inline-block', marginTop: '0.35rem', whiteSpace: compact ? 'nowrap' : 'normal' }}
        >
            {compact ? `${stats.version}: limited support` : text}
        </span>
    );
}

// The job state a queue opens on: problems first, then whatever has jobs.
function pickInitialState(counts) {
    for (const state of ['failed', 'active', 'waiting', 'delayed']) {
        if ((counts?.[state] || 0) > 0) return state;
    }
    return 'completed';
}

// selectedQueue / onSelectQueue: when given (inside a connection page), the
// open queue lives in the URL so Back, reload and links work.
export default function QueueBrowser({ connectionId, selectedQueue: selectedQueueProp, onSelectQueue }) {
    const { canOperate } = usePermissions();
    const [connections, setConnections] = useState([]);
    // Bumped when the queue's picked columns change, so the history panel reloads.
    const [profileKey, setProfileKey] = useState(0);
    const [selectedConnection, setSelectedConnection] = useState(connectionId || null);
    const [queues, setQueues] = useState([]);
    const [queueStats, setQueueStats] = useState({});
    const [internalQueue, setInternalQueue] = useState(null);
    const controlled = selectedQueueProp !== undefined;
    const selectedQueue = controlled ? selectedQueueProp : internalQueue;
    const setSelectedQueue = (name) => {
        if (onSelectQueue) onSelectQueue(name);
        if (!controlled) setInternalQueue(name);
    };
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [refreshKey, setRefreshKey] = useState(0); // Force refresh trigger
    // Rates and states per queue (null until the first answer), and the small
    // last-hour line for each row. Only loaded for the list of queues.
    const [flow, setFlow] = useState(null);
    const [flowAt, setFlowAt] = useState(null);
    const [sparks, setSparks] = useState(null);
    const look = useLook();
    const { confirm } = useConfirm();
    const toast = useToast();

    useEffect(() => {
        loadConnections();
    }, []);

    // Opening or leaving a queue starts at the top of the page.
    useEffect(() => {
        window.scrollTo({ top: 0 });
    }, [selectedQueue]);

    // Set selected connection when connectionId prop is provided
    useEffect(() => {
        if (connectionId) {
            setSelectedConnection(connectionId);
        }
    }, [connectionId]);

    useEffect(() => {
        if (selectedConnection) {
            loadQueues();
        }
    }, [selectedConnection]);

    // Auto-refresh stats for dashboard or detail view
    useEffect(() => {
        if (!selectedConnection || queues.length === 0) return;

        const fetchStats = async () => {
            if (selectedQueue) {
                // Refresh single queue stats when viewing detail
                try {
                    const data = await api.getQueueDetails(selectedConnection, selectedQueue);
                    setQueueStats(prev => ({ ...prev, [selectedQueue]: data }));
                } catch (err) {
                    console.error('Failed to refresh queue stats:', err);
                }
            } else {
                // Refresh all queue stats in one request when viewing dashboard
                try {
                    const data = await api.getQueueStats(selectedConnection);
                    if (!Array.isArray(data)) return;
                    setQueueStats(Object.fromEntries(
                        data.map(({ name, ...counts }) => [name, counts])
                    ));
                } catch (err) {
                    console.error('Failed to load queue stats:', err);
                }
            }
        };

        fetchStats(); // Initial load
        const interval = setInterval(fetchStats, 5000);

        return () => {
            clearInterval(interval);
        };
    }, [selectedConnection, queues.length, selectedQueue, refreshKey]);

    // The board's rates, states and blocked-queue verdict. A heavier read than
    // the counts above, so it refreshes less often; the last-hour lines only
    // move once a minute.
    useEffect(() => {
        if (!selectedConnection || selectedQueue) return undefined;
        let cancelled = false;
        let busy = false;
        setFlow(null);
        setSparks(null);

        const loadFlow = async () => {
            // On a slow link one answer can take longer than the interval.
            // Never stack requests.
            if (busy) return;
            busy = true;
            try {
                const data = await api.getThroughput(selectedConnection, 5);
                if (cancelled || !Array.isArray(data?.queues)) return;
                setFlow(Object.fromEntries(data.queues.map((q) => [q.name, q])));
                setFlowAt(Date.now());
            } catch (err) {
                console.error('Failed to load queue rates:', err);
            } finally {
                busy = false;
            }
        };
        const loadSparks = async () => {
            try {
                const data = await api.getSparklines(selectedConnection, 60);
                if (!cancelled && data?.queues) setSparks(data.queues);
            } catch (err) {
                console.error('Failed to load queue history:', err);
            }
        };

        loadFlow();
        loadSparks();
        const flowTimer = setInterval(loadFlow, 15000);
        const sparkTimer = setInterval(loadSparks, 60000);
        return () => {
            cancelled = true;
            clearInterval(flowTimer);
            clearInterval(sparkTimer);
        };
    }, [selectedConnection, selectedQueue, refreshKey]);

    const boardRows = useMemo(() => buildRows(queues, queueStats, flow), [queues, queueStats, flow]);
    const verdict = useMemo(() => buildVerdict(boardRows, { loaded: flow !== null }), [boardRows, flow]);

    const loadConnections = async () => {
        try {
            const data = await api.getConnections();
            setConnections(Array.isArray(data) ? data : []);
            if (data.length > 0 && !selectedConnection) {
                setSelectedConnection(data[0].id);
            }
        } catch (err) {
            setError('Failed to load connections');
        }
    };

    const loadQueues = async () => {
        if (!selectedConnection) return;

        setLoading(true);
        try {
            const data = await api.getQueueStats(selectedConnection);
            if (!Array.isArray(data)) {
                throw new Error(data?.error || 'Unexpected response');
            }
            setQueues(data.map(q => q.name));
            setQueueStats(Object.fromEntries(data.map(({ name, ...counts }) => [name, counts])));
            setError('');
        } catch (err) {
            setError('Failed to load queues');
            setQueues([]);
        } finally {
            setLoading(false);
        }
    };

    const refreshCurrentView = () => {
        // Trigger re-fetch by updating refreshKey
        setRefreshKey(prev => prev + 1);
    };

    const handleQueueClick = (queueName) => {
        setSelectedQueue(queueName);
    };

    const handleBackToDashboard = () => {
        setSelectedQueue(null);
    };

    const handlePauseResume = async (queueName, isPaused) => {
        try {
            if (isPaused) {
                await api.resumeQueue(selectedConnection, queueName);
                toast.success(`Queue "${queueName}" resumed`);
            } else {
                await api.pauseQueue(selectedConnection, queueName);
                toast.success(`Queue "${queueName}" paused`);
            }
            refreshCurrentView();
        } catch (err) {
            toast.error(`Failed to ${isPaused ? 'resume' : 'pause'} queue`);
        }
    };

    const handleClean = async (queueName, type) => {
        const confirmed = await confirm({
            title: type === 'completed' ? 'Clean Completed Jobs' : 'Delete Failed Jobs',
            message: type === 'completed'
                ? `Remove all completed jobs from "${queueName}"?`
                : `Delete all failed jobs from "${queueName}"? This action cannot be undone.`,
            confirmText: type === 'completed' ? 'Clean' : 'Delete Failed',
            cancelText: 'Cancel',
            type: type === 'completed' ? 'warning' : 'danger'
        });

        if (!confirmed) return;

        try {
            const result = await api.cleanQueue(selectedConnection, queueName, type);
            toast.success(`${type === 'completed' ? 'Cleaned' : 'Deleted'} ${result.cleaned || 0} jobs from "${queueName}"`);
            refreshCurrentView();
        } catch (err) {
            toast.error(`Failed to ${type === 'completed' ? 'clean' : 'delete'} jobs: ${err.message || 'Unknown error'}`);
        }
    };

    const handleEmpty = async (queueName) => {
        const confirmed = await confirm({
            title: 'Empty Queue',
            message: `This permanently removes every waiting job from "${queueName}". Active, delayed, completed and failed jobs are kept. This cannot be undone.`,
            confirmText: 'Empty Queue',
            cancelText: 'Cancel',
            type: 'danger',
            requireText: queueName,
        });

        if (!confirmed) return;

        try {
            await api.emptyQueue(selectedConnection, queueName);
            toast.success(`Queue "${queueName}" emptied successfully`);
            refreshCurrentView();
        } catch (err) {
            toast.error(`Failed to empty queue: ${err.message || 'Unknown error'}`);
        }
    };

    const getConnectionName = (id) => {
        const conn = connections.find(c => c.id === parseInt(id));
        return conn ? conn.name : '';
    };

    // If a specific queue is selected, show the detail view
    if (selectedQueue) {
        const queueDetails = queueStats[selectedQueue];

        return (
            <div>
                <button onClick={handleBackToDashboard} className="btn btn-secondary btn-small mb-3" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <ChevronLeft size={16} /> All queues
                </button>

                <div className="card mb-4">
                    <div className="flex justify-between items-start mb-3">
                        <div>
                            <h3 style={{ margin: 0, marginBottom: '0.5rem' }}>{selectedQueue}</h3>
                            <p className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
                                Connection: {getConnectionName(selectedConnection)}
                                {queueDetails?.version && <> · {queueDetails.version}</>}
                            </p>
                            <VersionWarning stats={queueDetails} />
                        </div>
                        {queueDetails?.paused && (
                            <span className="badge badge-warning" style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                                <Pause size={14} /> Paused
                            </span>
                        )}
                    </div>

                    {queueDetails && (
                        <>
                            <div className="mb-3">
                                <CountTiles counts={queueDetails} />
                            </div>

                            {/* Controls */}
                            <AccessNotice connectionId={selectedConnection} />
                            {canOperate(selectedConnection) && (
                            <div className="flex gap-2" style={{ flexWrap: 'wrap' }}>
                                <button
                                    onClick={() => handlePauseResume(selectedQueue, queueDetails.paused)}
                                    className={queueDetails.paused ? 'btn btn-success btn-small' : 'btn btn-secondary btn-small'}
                                    style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                                >
                                    {queueDetails.paused ? <><Play size={16} /> Resume</> : <><Pause size={16} /> Pause</>}
                                </button>
                                <button
                                    onClick={() => handleClean(selectedQueue, 'completed')}
                                    className="btn btn-secondary btn-small"
                                    style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                                >
                                    <Sparkles size={16} /> Clean
                                </button>
                                <button
                                    onClick={() => handleClean(selectedQueue, 'failed')}
                                    className="btn btn-danger btn-small"
                                    style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                                >
                                    <Trash2 size={16} /> Clean Failed
                                </button>
                                <button
                                    onClick={() => handleEmpty(selectedQueue)}
                                    className="btn btn-danger btn-small"
                                    style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                                >
                                    <AlertTriangle size={16} /> Empty All
                                </button>
                            </div>
                            )}
                        </>
                    )}
                </div>

                {/* Jobs first: they are what you open a queue for. The list
                    opens on failures when there are any. It mounts once the
                    counts are known, so that choice uses real numbers. */}
                {queueDetails ? (
                    <JobList
                        key={`${selectedConnection}-${selectedQueue}`}
                        connectionId={selectedConnection}
                        queueName={selectedQueue}
                        onJobAction={refreshCurrentView}
                        refreshKey={refreshKey}
                        counts={queueDetails}
                        initialState={pickInitialState(queueDetails)}
                        onProfileChange={() => setProfileKey((k) => k + 1)}
                    />
                ) : (
                    <div className="card mb-4"><div className="spinner"></div></div>
                )}

                <JobHistoryPanel
                    key={`history-${selectedConnection}-${selectedQueue}`}
                    connectionId={selectedConnection}
                    queueName={selectedQueue}
                    profileKey={profileKey}
                />

                <QueueDebug
                    connectionId={selectedConnection}
                    queueName={selectedQueue}
                    onChanged={refreshCurrentView}
                />
            </div>
        );
    }

    // Dashboard view - show all queues
    return (
        <div>
            {/* Only show header when NOT embedded (no connectionId prop) */}
            {!connectionId && (
                <div className="mb-4">
                    <h1 style={{ marginBottom: '0.5rem' }}>Queue Browser</h1>
                    <p className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
                        Monitor all BullMQ queues
                    </p>
                </div>
            )}

            {error && (
                <div className="alert alert-error mb-3" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <AlertTriangle size={18} />
                    {error}
                </div>
            )}

            {/* Connection Selector - Hide when connectionId is provided */}
            {!connectionId && (
                <div className="card mb-4">
                    <h4 style={{ marginBottom: '1rem' }}>Connection</h4>
                    {connections.length === 0 ? (
                        <p style={{ color: 'var(--text-tertiary)' }}>No connections available</p>
                    ) : (
                        <select
                            className="form-select"
                            value={selectedConnection || ''}
                            onChange={(e) => {
                                setSelectedConnection(e.target.value);
                                setSelectedQueue(null);
                            }}
                        >
                            {connections.map((conn) => (
                                <option key={conn.id} value={conn.id}>
                                    {conn.name} ({conn.host}:{conn.port})
                                </option>
                            ))}
                        </select>
                    )}
                </div>
            )}

            {/* Redis Statistics - Hide when connectionId is provided */}
            {selectedConnection && !selectedQueue && !connectionId && (
                <div style={{ marginBottom: '1.5rem' }}>
                    <RedisStats connectionId={selectedConnection} />
                </div>
            )}

            {/* Alert Settings - Hide when connectionId is provided */}
            {selectedConnection && !selectedQueue && !connectionId && (
                <div style={{ marginBottom: '1.5rem' }}>
                    <AlertSettings
                        connectionId={selectedConnection}
                        connectionName={getConnectionName(selectedConnection)}
                    />
                </div>
            )}

            {queues.length > 0 && (
                <Verdict
                    verdict={verdict}
                    title={getConnectionName(selectedConnection)}
                    queueCount={queues.length}
                    updatedAt={flowAt}
                    onOpenQueue={handleQueueClick}
                />
            )}

            {loading ? (
                <div className="spinner"></div>
            ) : queues.length === 0 ? (
                <div className="card text-center">
                    <h3 style={{ color: 'var(--text-secondary)' }}>No queues found</h3>
                    <p style={{ color: 'var(--text-tertiary)' }}>
                        {selectedConnection
                            ? 'No BullMQ queues in this Redis database. If your app uses a custom key prefix, set it on the connection (Edit).'
                            : 'Select a connection first'}
                    </p>
                </div>
            ) : (
                <QueueBoard
                    rows={boardRows}
                    sparks={sparks}
                    look={look}
                    onOpen={handleQueueClick}
                    renderBadges={(stats) => <VersionWarning stats={stats} compact />}
                />
            )}
        </div>
    );
}
