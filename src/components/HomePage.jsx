import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../utils/api';
import StatCard from './StatCard';
import ActivityFeed from './ActivityFeed';
import EmptyState from './EmptyState';
import SkeletonLoader from './SkeletonLoader';
import { useToast } from './Toast';
import { Cable, ListTodo, BarChart3, X, Plus, Settings, AlertTriangle } from 'lucide-react';

// Map a backend audit-log row to an ActivityFeed item.
const AUDIT_TYPE_MAP = {
    'queue.pause': 'queue_paused',
    'queue.resume': 'queue_resumed',
    'connection.create': 'connection_added',
    'connection.delete': 'connection_removed',
    'job.remove': 'job_failed',
    'job.retry': 'job_completed',
};

function auditToActivity(row) {
    let details = {};
    try {
        details = row.details ? JSON.parse(row.details) : {};
    } catch {
        details = {};
    }

    const messages = {
        'login.success': 'Signed in',
        'login.failed': 'Failed sign-in attempt',
        'logout': 'Signed out',
        'user.register': 'Account created',
        'password.change': 'Password changed',
        'connection.create': `Connection "${details.name || ''}" added`,
        'connection.update': `Connection "${details.name || ''}" updated`,
        'connection.delete': 'Connection removed',
        'queue.pause': `Queue "${details.queueName || ''}" paused`,
        'queue.resume': `Queue "${details.queueName || ''}" resumed`,
        'queue.clean': `Queue "${details.queueName || ''}" cleaned`,
        'queue.empty': `Queue "${details.queueName || ''}" emptied`,
        'job.retry': `Job ${details.jobId ?? ''} retried`,
        'job.remove': `Job ${details.jobId ?? ''} removed`,
        'job.promote': `Job ${details.jobId ?? ''} promoted`,
    };

    // SQLite CURRENT_TIMESTAMP is "YYYY-MM-DD HH:MM:SS" in UTC.
    const ts = row.created_at
        ? new Date(row.created_at.replace(' ', 'T') + 'Z').getTime()
        : Date.now();

    return {
        id: row.id,
        type: AUDIT_TYPE_MAP[row.action] || 'default',
        message: messages[row.action] || row.action,
        queue: details.queueName,
        timestamp: ts,
    };
}

export default function HomePage() {
    const navigate = useNavigate();
    const toast = useToast();
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(false);
    const [aggregateStats, setAggregateStats] = useState({
        totalConnections: 0,
        totalQueues: 0,
        totalJobs: 0,
        failedJobs: 0,
        activeJobs: 0,
        waitingJobs: 0
    });
    const [connections, setConnections] = useState([]);
    const [connectionStatus, setConnectionStatus] = useState({});
    const [recentActivity, setRecentActivity] = useState([]);
    const intervalRef = useRef(null);

    const loadActivity = async () => {
        try {
            const logs = await api.getAuditLogs(8);
            setRecentActivity(Array.isArray(logs) ? logs.map(auditToActivity) : []);
        } catch (err) {
            // Activity is non-critical; ignore failures silently.
        }
    };

    const loadData = async ({ silent = false } = {}) => {
        try {
            const connectionsData = await api.getConnections();
            const list = Array.isArray(connectionsData) ? connectionsData : [];
            setConnections(list);
            setError(false);

            if (list.length > 0) {
                await calculateAggregateStats(list);
            } else {
                setAggregateStats((s) => ({ ...s, totalConnections: 0 }));
            }

            await loadActivity();
        } catch (err) {
            console.error('Failed to load home data:', err);
            if (!silent) {
                setError(true);
                toast.error('Failed to load dashboard data');
            }
        } finally {
            setLoading(false);
        }
    };

    const calculateAggregateStats = async (connectionsData) => {
        const status = {};

        // One request per connection returns every queue with its counts.
        // Previously this fanned out to a request per queue, which on three
        // connections with ~54 queues meant ~57 round trips per refresh.
        const perConnection = await Promise.all(
            connectionsData.map(async (connection) => {
                try {
                    const stats = await api.getQueueStats(connection.id);
                    if (!Array.isArray(stats)) throw new Error(stats?.error || 'Unexpected response');

                    status[connection.id] = 'online';
                    return { queueCount: stats.length, details: stats };
                } catch (err) {
                    // A failed queue listing means the connection is unreachable.
                    status[connection.id] = 'offline';
                    return { queueCount: 0, details: [] };
                }
            })
        );

        let totalQueues = 0;
        let totalJobs = 0;
        let failedJobs = 0;
        let activeJobs = 0;
        let waitingJobs = 0;

        for (const { queueCount, details } of perConnection) {
            totalQueues += queueCount;
            for (const d of details) {
                if (!d) continue;
                totalJobs += (d.waiting || 0) + (d.active || 0) + (d.completed || 0) +
                    (d.failed || 0) + (d.delayed || 0);
                failedJobs += d.failed || 0;
                activeJobs += d.active || 0;
                waitingJobs += d.waiting || 0;
            }
        }

        setConnectionStatus(status);
        setAggregateStats({
            totalConnections: connectionsData.length,
            totalQueues,
            totalJobs,
            failedJobs,
            activeJobs,
            waitingJobs
        });
    };

    useEffect(() => {
        loadData();

        // Poll every 10s, but only while the tab is visible to avoid wasting
        // requests (and Redis calls) in the background.
        const startPolling = () => {
            if (intervalRef.current) return;
            // 30s is plenty for an overview page and keeps background load on
            // production Redis low. Individual views poll faster when opened.
            intervalRef.current = setInterval(() => loadData({ silent: true }), 30000);
        };
        const stopPolling = () => {
            clearInterval(intervalRef.current);
            intervalRef.current = null;
        };

        const handleVisibility = () => {
            if (document.hidden) {
                stopPolling();
            } else {
                loadData({ silent: true });
                startPolling();
            }
        };

        if (!document.hidden) startPolling();
        document.addEventListener('visibilitychange', handleVisibility);

        return () => {
            stopPolling();
            document.removeEventListener('visibilitychange', handleVisibility);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);


    if (loading) {
        return (
            <div>
                <div className="mb-4">
                    <h1 style={{ marginBottom: '0.5rem' }}>Home</h1>
                    <p className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
                        Monitor your BullMQ queues across all connections
                    </p>
                </div>
                <div className="grid grid-4 mb-4">
                    <SkeletonLoader type="stat-card" count={4} />
                </div>
                <div className="card mb-4">
                    <SkeletonLoader type="list-item" count={4} />
                </div>
            </div>
        );
    }

    if (error) {
        return (
            <div>
                <div className="mb-4">
                    <h1 style={{ marginBottom: '0.5rem' }}>Home</h1>
                </div>
                <div className="card text-center" style={{ padding: '3rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '1rem', color: 'var(--accent-error)' }}>
                        <AlertTriangle size={48} />
                    </div>
                    <h3 style={{ marginBottom: '0.5rem' }}>Couldn't load dashboard</h3>
                    <p className="text-sm" style={{ color: 'var(--text-tertiary)', marginBottom: '1.5rem' }}>
                        There was a problem fetching your data. Check that the server is running and try again.
                    </p>
                    <button
                        className="btn btn-primary"
                        onClick={() => { setLoading(true); setError(false); loadData(); }}
                    >
                        Retry
                    </button>
                </div>
            </div>
        );
    }

    return (
        <div>
            {/* Hero Section */}
            <div className="mb-4">
                <h1 style={{ marginBottom: '0.5rem' }}>Home</h1>
                <p className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
                    Monitor your BullMQ queues across all connections
                </p>
            </div>

            {/* Aggregate Stats */}
            <div className="grid grid-4 mb-4">
                <StatCard
                    icon={Cable}
                    label="Total Connections"
                    value={aggregateStats.totalConnections}
                    color="primary"
                    onClick={() => navigate('/connections')}
                />
                <StatCard
                    icon={ListTodo}
                    label="Total Queues"
                    value={aggregateStats.totalQueues}
                    color="info"
                />
                <StatCard
                    icon={BarChart3}
                    label="Active Jobs"
                    value={aggregateStats.activeJobs}
                    color="warning"
                />
                <StatCard
                    icon={X}
                    label="Failed Jobs"
                    value={aggregateStats.failedJobs}
                    color="error"
                    onClick={() => aggregateStats.failedJobs > 0 && navigate(
                        connections.length === 1 ? `/connections/${connections[0].id}/all-jobs` : '/connections'
                    )}
                />
            </div>

            <div className="grid grid-2">
                {/* Connection Overview Cards */}
                <div className="card">
                    <h3 style={{ marginBottom: '1rem' }}>Connections</h3>

                    {connections.length === 0 ? (
                        <EmptyState
                            icon={Cable}
                            title="No Connections"
                            message="Add your first Redis connection to start monitoring your BullMQ queues"
                            action={() => navigate('/connections')}
                            actionText="Add Connection"
                        />
                    ) : (
                        <div className="flex flex-col gap-2">
                            {connections.map((conn) => {
                                const status = connectionStatus[conn.id] || 'checking';
                                const statusLabel = status === 'online' ? 'Online'
                                    : status === 'offline' ? 'Offline' : 'Checking';
                                return (
                                    <button
                                        key={conn.id}
                                        type="button"
                                        className="connection-overview-card unstyled-button"
                                        onClick={() => navigate(`/connections/${conn.id}/overview`)}
                                        style={{
                                            padding: '1rem',
                                            background: 'var(--tint-accent)',
                                            borderRadius: 'var(--radius-md)',
                                            border: '1px solid var(--border-color)',
                                            cursor: 'pointer',
                                            transition: 'var(--transition)'
                                        }}
                                    >
                                        <div className="flex items-center justify-between">
                                            <div>
                                                <div style={{ fontWeight: 600, marginBottom: '0.25rem' }}>
                                                    {conn.name}
                                                </div>
                                                <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                                                    {conn.host}:{conn.port}
                                                </div>
                                            </div>
                                            <span
                                                className={`badge ${status === 'online' ? 'badge-success' : status === 'offline' ? 'badge-error' : 'badge-warning'}`}
                                                style={{ display: 'flex', alignItems: 'center' }}
                                            >
                                                <span className={`status-dot ${status}`} aria-hidden="true" />
                                                {statusLabel}
                                            </span>
                                        </div>
                                    </button>
                                );
                            })}
                        </div>
                    )}
                </div>

                <ActivityFeed activities={recentActivity} />
            </div>
        </div>
    );
}
