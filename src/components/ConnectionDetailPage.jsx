import { useState, useEffect } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { api } from '../utils/api';
import { useToast } from './Toast';
import { useConfirm } from './ConfirmDialog';
import QueueBrowser from './QueueBrowser';
import RedisStats from './RedisStats';
import AlertSettings from './AlertSettings';
import CrossQueueJobs from './CrossQueueJobs';
import ThroughputPanel from './ThroughputPanel';
import JobFinder from './JobFinder';
import SloPanel from './SloPanel';
import { useBreadcrumbLabel } from '../utils/breadcrumbs';
import { usePermissions } from '../utils/permissions';
import { BarChart3, ListTodo, TrendingUp, Bell, Lock, Search, Edit, Trash2, ChevronLeft, ChevronRight, Layers, Gauge, Target } from 'lucide-react';

export default function ConnectionDetailPage() {
    const { isAdmin } = usePermissions();
    const params = useParams();
    const { id } = params;
    // /connections/:id/queues/:queueName opens one queue inside the Queues tab.
    const queueName = params.queueName || null;
    const tab = queueName ? 'queues' : (params.tab || 'overview');
    const navigate = useNavigate();
    const toast = useToast();
    const { confirm } = useConfirm();
    const [connection, setConnection] = useState(null);
    const [queues, setQueues] = useState([]);
    const [queueStats, setQueueStats] = useState({});
    const [loading, setLoading] = useState(true);
    // The queue list can take a while on a slow link (first scan after a
    // restart); show that instead of a misleading "0 queues".
    const [queuesLoading, setQueuesLoading] = useState(true);
    const [queuesError, setQueuesError] = useState(null);
    const [activeTab, setActiveTab] = useState(tab);

    useEffect(() => {
        loadConnection();
        loadQueues();
    }, [id]);

    useEffect(() => {
        setActiveTab(tab || 'overview');
    }, [tab]);

    useBreadcrumbLabel(id, connection?.name);

    const loadConnection = async () => {
        try {
            const connections = await api.getConnections();
            const conn = connections.find(c => c.id === parseInt(id));
            if (conn) {
                setConnection(conn);
            } else {
                toast.error('Connection not found');
                navigate('/connections');
            }
            setLoading(false);
        } catch (err) {
            toast.error('Failed to load connection');
            setLoading(false);
        }
    };

    const loadQueues = async () => {
        setQueuesLoading(true);
        setQueuesError(null);
        try {
            // One request returns every queue plus its counts.
            const data = await api.getQueueStats(id);
            if (!Array.isArray(data)) {
                throw new Error(data?.error || 'Unexpected response');
            }

            setQueues(data.map(q => q.name));
            setQueueStats(Object.fromEntries(data.map(({ name, ...counts }) => [name, counts])));
        } catch (err) {
            console.error('Failed to load queues:', err);
            setQueues([]);
            setQueueStats({});
            setQueuesError(err.message || 'Failed to load queues');
        } finally {
            setQueuesLoading(false);
        }
    };

    const handleTest = async () => {
        try {
            const result = await api.testConnection(id);
            if (result.success) {
                toast.success('Connection successful!');
            } else {
                toast.error(result.error || 'Connection failed');
            }
        } catch (err) {
            toast.error(`Connection failed: ${err.message}`);
        }
    };

    const handleEdit = () => {
        // Navigate to connections page (edit modal will be in ConnectionList)
        navigate('/connections');
    };

    const handleDelete = async () => {
        const confirmed = await confirm({
            title: 'Delete Connection',
            message: `Are you sure you want to delete "${connection?.name}"?`,
            confirmText: 'Delete',
            cancelText: 'Cancel',
            type: 'danger'
        });

        if (!confirmed) return;

        try {
            await api.deleteConnection(id);
            toast.success('Connection deleted successfully');
            navigate('/connections');
        } catch (err) {
            toast.error('Failed to delete connection');
        }
    };

    const handleTabChange = (newTab) => {
        setActiveTab(newTab);
        navigate(`/connections/${id}/${newTab}`);
    };

    if (loading) {
        return (
            <div className="flex justify-center items-center" style={{ minHeight: '400px' }}>
                <div className="spinner"></div>
            </div>
        );
    }

    if (!connection) {
        return null;
    }

    const tabs = [
        { id: 'overview', label: 'Overview', icon: BarChart3 },
        { id: 'queues', label: 'Queues', icon: ListTodo },
        { id: 'all-jobs', label: 'All Jobs', icon: Layers },
        { id: 'throughput', label: 'Throughput', icon: Gauge },
        { id: 'stats', label: 'Stats', icon: TrendingUp },
        { id: 'slos', label: 'SLOs', icon: Target },
        { id: 'alerts', label: 'Alerts', icon: Bell }
    ];

    const totalJobs = Object.values(queueStats).reduce((acc, stats) => {
        if (!stats) return acc;
        return acc + (stats.waiting || 0) + (stats.active || 0) +
            (stats.completed || 0) + (stats.failed || 0) + (stats.delayed || 0);
    }, 0);

    const failedJobs = Object.values(queueStats).reduce((acc, stats) => {
        return acc + (stats?.failed || 0);
    }, 0);

    return (
        <div>
            {/* Connection Header */}
            <div className="card mb-4" style={{ padding: '1.25rem 1.5rem' }}>
                <div className="flex justify-between items-start page-header" style={{ gap: '1rem' }}>
                    <div style={{ minWidth: 0 }}>
                        <h2 style={{ margin: 0, marginBottom: '0.5rem', overflowWrap: 'anywhere' }}>{connection.name}</h2>
                        <div className="flex gap-1 items-center" style={{ flexWrap: 'wrap' }}>
                            <span className="badge badge-primary">
                                {connection.host}:{connection.port}
                            </span>
                            <span className="badge badge-info">DB {connection.database}</span>
                            {connection.read_only === 1 && (
                                <span className="badge badge-warning" title="Nothing in this Redis can be changed from the dashboard">read-only</span>
                            )}
                            {connection.tls === 1 && (
                                <span className="badge badge-success" style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                                    <Lock size={14} /> TLS
                                </span>
                            )}
                            <span className="badge badge-success">
                                <span className="status-dot online"></span> Online
                            </span>
                        </div>
                    </div>

                    <div className="flex gap-2 page-header-actions" style={{ alignItems: 'flex-start' }}>
                        <button
                            onClick={handleTest}
                            className="btn btn-secondary btn-small"
                            style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                        >
                            <Search size={16} /> Test
                        </button>
                        {isAdmin && <>
                        <button
                            onClick={handleEdit}
                            className="btn btn-secondary btn-small"
                            style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                        >
                            <Edit size={16} /> Edit
                        </button>
                        <button
                            onClick={handleDelete}
                            className="btn btn-danger-ghost btn-small"
                            style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                        >
                            <Trash2 size={16} /> Delete
                        </button>
                        </>}
                    </div>
                </div>
            </div>

            {/* Tabs Navigation */}
            <div className="tabs-nav mb-4">
                {tabs.map(tabItem => {
                    const IconComponent = tabItem.icon;
                    return (
                        <button
                            key={tabItem.id}
                            className={`tab-item ${activeTab === tabItem.id ? 'active' : ''}`}
                            onClick={() => handleTabChange(tabItem.id)}
                            style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                        >
                            <IconComponent size={18} />
                            <span>{tabItem.label}</span>
                        </button>
                    );
                })}
            </div>

            {/* Tab Content */}
            <div className="tab-content">
                {activeTab === 'overview' && (
                    <div>
                        <div className="grid grid-3 mb-4">
                            <div className="card">
                                <div className="text-xs" style={{ color: 'var(--text-tertiary)', marginBottom: '0.5rem' }}>
                                    Total Queues
                                </div>
                                <div className="count-tile-value" style={{ fontSize: '1.9rem' }}>
                                    {queuesLoading ? '…' : queues.length}
                                </div>
                            </div>
                            <div className="card">
                                <div className="text-xs" style={{ color: 'var(--text-tertiary)', marginBottom: '0.5rem' }}>
                                    Total Jobs
                                </div>
                                <div className="count-tile-value" style={{ fontSize: '1.9rem' }}>
                                    {queuesLoading ? '…' : totalJobs.toLocaleString()}
                                </div>
                            </div>
                            <div className="card">
                                <div className="text-xs" style={{ color: 'var(--text-tertiary)', marginBottom: '0.5rem' }}>
                                    Failed Jobs
                                </div>
                                {/* Red only when there is something to be red about. */}
                                <div className="count-tile-value" style={{ fontSize: '1.9rem', color: failedJobs > 0 ? 'var(--tone-bad)' : 'var(--text-tertiary)' }}>
                                    {queuesLoading ? '…' : failedJobs.toLocaleString()}
                                </div>
                            </div>
                        </div>

                        <div className="card">
                            <h3 style={{ marginBottom: '1rem' }}>Queues</h3>
                            {queuesLoading ? (
                                <p style={{ color: 'var(--text-tertiary)' }} role="status">
                                    Loading queues… The first scan of a large or remote Redis can take a few seconds.
                                </p>
                            ) : queuesError ? (
                                <p style={{ color: 'var(--accent-error)' }} role="alert">
                                    Could not load queues: {queuesError}
                                </p>
                            ) : queues.length === 0 ? (
                                <p style={{ color: 'var(--text-tertiary)' }}>No queues found</p>
                            ) : (
                                (() => {
                                    // Queues with failures or work in flight, worst first.
                                    const score = (st) => (st?.failed || 0) * 1e6 + ((st?.waiting || 0) + (st?.active || 0)) * 1e3 + (st?.delayed || 0);
                                    const attention = queues.filter((q) => score(queueStats[q]) > 0)
                                        .sort((a, b) => score(queueStats[b]) - score(queueStats[a]));
                                    if (attention.length === 0) {
                                        return <p style={{ color: 'var(--text-tertiary)' }}>All {queues.length} queues are clear: nothing waiting, failed or delayed.</p>;
                                    }
                                    return (
                                        <table className="data-table">
                                            <thead>
                                                <tr>
                                                    <th>Needs attention</th>
                                                    <th className="num">Waiting</th>
                                                    <th className="num">Active</th>
                                                    <th className="num">Delayed</th>
                                                    <th className="num">Failed</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {attention.slice(0, 8).map((queueName) => {
                                                    const st = queueStats[queueName] || {};
                                                    const open = () => navigate(`/connections/${id}/queues/${encodeURIComponent(queueName)}`);
                                                    return (
                                                        <tr key={queueName} className="row-link" tabIndex={0} onClick={open}
                                                            onKeyDown={(e) => { if (e.key === 'Enter') open(); }}>
                                                            <td><span className="queue-name">{queueName}</span></td>
                                                            {['waiting', 'active', 'delayed', 'failed'].map((k) => (
                                                                <td key={k} className={`num${!st[k] ? ' zero' : ''}${k === 'failed' && st[k] > 0 ? ' danger' : ''}`}>
                                                                    {(st[k] || 0).toLocaleString()}
                                                                </td>
                                                            ))}
                                                        </tr>
                                                    );
                                                })}
                                            </tbody>
                                        </table>
                                    );
                                })()
                            )}
                            {queues.length > 4 && (
                                <div style={{ marginTop: '1rem', textAlign: 'center' }}>
                                    <button
                                        className="btn btn-secondary btn-small"
                                        onClick={() => handleTabChange('queues')}
                                    >
                                        All {queues.length} queues <ChevronRight size={16} />
                                    </button>
                                </div>
                            )}
                        </div>
                    </div>
                )}

                {activeTab === 'queues' && (
                    <QueueBrowser
                        connectionId={id}
                        selectedQueue={queueName}
                        onSelectQueue={(name) => navigate(name ? `/connections/${id}/queues/${encodeURIComponent(name)}` : `/connections/${id}/queues`)}
                    />
                )}

                {activeTab === 'all-jobs' && (
                    <>
                        <JobFinder
                            connectionId={id}
                            onOpenQueue={() => navigate(`/connections/${id}/queues`)}
                        />
                        <CrossQueueJobs connectionId={id} defaultState="failed" />
                    </>
                )}

                {activeTab === 'throughput' && (
                    <ThroughputPanel connectionId={id} />
                )}

                {activeTab === 'stats' && (
                    <RedisStats connectionId={id} />
                )}

                {activeTab === 'slos' && (
                    <SloPanel connectionId={id} />
                )}

                {activeTab === 'alerts' && (
                    <AlertSettings connectionId={id} connectionName={connection.name} />
                )}
            </div>
        </div>
    );
}
