import { BarChart3, AlertTriangle, Info } from 'lucide-react';
import { useState, useEffect } from 'react';
import { api } from '../utils/api';

export default function RedisStats({ connectionId }) {
    const [stats, setStats] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);

    useEffect(() => {
        if (connectionId) {
            loadStats();
            const interval = setInterval(loadStats, 5000); // Refresh every 5 seconds
            return () => clearInterval(interval);
        }
    }, [connectionId]);

    const loadStats = async () => {
        try {
            const data = await api.getRedisInfo(connectionId);
            setStats(data);
            setError(null);
        } catch (err) {
            console.error('Failed to load Redis stats:', err);
            setError(err.message);
        } finally {
            setLoading(false);
        }
    };

    const formatBytes = (bytes) => {
        if (!bytes) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return Math.round((bytes / Math.pow(k, i)) * 100) / 100 + ' ' + sizes[i];
    };

    const formatNumber = (num) => {
        if (!num) return '0';
        return num.toLocaleString();
    };

    if (loading) {
        return (
            <div className="card">
                <h4>Redis Statistics</h4>
                <div className="spinner"></div>
            </div>
        );
    }

    if (error) {
        return (
            <div className="card">
                <h4>Redis Statistics</h4>
                <div className="alert alert-error">Failed to load Redis stats: {error}</div>
            </div>
        );
    }

    if (!stats) return null;

    const memoryUsagePercent = stats.memory.total_system_memory
        ? ((stats.memory.used_memory / stats.memory.total_system_memory) * 100).toFixed(2)
        : 0;

    // Check for critical memory conditions
    const isCriticalMemory = memoryUsagePercent > 90;
    const isHighMemory = memoryUsagePercent > 80;
    const hasHighFragmentation = stats.memory.mem_fragmentation_ratio > 1.5;

    return (
        <div className="card">
            <h4 style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <BarChart3 size={20} /> Redis Statistics
            </h4>

            {/* OOM Warning Alerts */}
            {isCriticalMemory && (
                <div className="alert alert-error mb-3" style={{
                    background: 'var(--tint-bad)',
                    border: '1px solid var(--edge-bad)',
                    animation: 'pulse 2s ease-in-out infinite'
                }}>
                    <strong style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <AlertTriangle size={18} /> CRITICAL: Out of Memory Risk!
                    </strong>
                    <div style={{ marginTop: '0.5rem', fontSize: '0.875rem' }}>
                        Redis is using {memoryUsagePercent}% of available memory.
                        Connection errors and data loss may occur.
                        <strong> Clean old jobs immediately or increase Redis memory limit.</strong>
                    </div>
                </div>
            )}

            {isHighMemory && !isCriticalMemory && (
                <div className="alert alert-error mb-3" style={{
                    background: 'var(--tint-warn)',
                    border: '1px solid var(--edge-warn)'
                }}>
                    <strong><AlertTriangle size={18} /> WARNING: High Memory Usage</strong>
                    <div style={{ marginTop: '0.5rem', fontSize: '0.875rem' }}>
                        Redis is using {memoryUsagePercent}% of available memory.
                        Consider cleaning completed/failed jobs to free up space.
                    </div>
                </div>
            )}

            {hasHighFragmentation && (
                <div className="alert alert-info mb-3">
                    <strong><Info size={18} /> High Memory Fragmentation</strong>
                    <div style={{ marginTop: '0.5rem', fontSize: '0.875rem' }}>
                        Fragmentation ratio: {stats.memory.mem_fragmentation_ratio.toFixed(2)}.
                        Consider restarting Redis during low-traffic periods to reclaim memory.
                    </div>
                </div>
            )}

            <div className="grid grid-3 gap-3 mb-4">
                {/* Server Info */}
                <div style={{
                    background: 'var(--bg-tertiary)',
                    padding: '1rem',
                    borderRadius: '8px',
                    border: '1px solid var(--border-color)'
                }}>
                    <div style={{ fontSize: '0.8125rem', color: 'var(--text-tertiary)', marginBottom: '0.5rem' }}>
                        SERVER
                    </div>
                    <div style={{ fontSize: '1.25rem', fontWeight: '600', marginBottom: '0.25rem' }}>
                        v{stats.server.version}
                    </div>
                    <div style={{ fontSize: '0.875rem', color: 'var(--text-secondary)' }}>
                        Uptime: {stats.server.uptime_days}d {stats.server.uptime_hours}h
                    </div>
                </div>

                {/* Memory Usage */}
                <div style={{
                    background: 'var(--bg-tertiary)',
                    padding: '1rem',
                    borderRadius: '8px',
                    border: '1px solid var(--border-color)'
                }}>
                    <div style={{ fontSize: '0.8125rem', color: 'var(--text-tertiary)', marginBottom: '0.5rem' }}>
                        MEMORY USED
                    </div>
                    <div style={{ fontSize: '1.25rem', fontWeight: '600', marginBottom: '0.25rem' }}>
                        {stats.memory.used_memory_human}
                    </div>
                    <div style={{ fontSize: '0.875rem', color: 'var(--text-secondary)' }}>
                        {memoryUsagePercent}% of {stats.memory.total_system_memory_human}
                    </div>
                </div>

                {/* Operations */}
                <div style={{
                    background: 'var(--bg-tertiary)',
                    padding: '1rem',
                    borderRadius: '8px',
                    border: '1px solid var(--border-color)'
                }}>
                    <div style={{ fontSize: '0.8125rem', color: 'var(--text-tertiary)', marginBottom: '0.5rem' }}>
                        OPS/SEC
                    </div>
                    <div style={{ fontSize: '1.25rem', fontWeight: '600', marginBottom: '0.25rem' }}>
                        {formatNumber(stats.stats.instantaneous_ops_per_sec)}
                    </div>
                    <div style={{ fontSize: '0.875rem', color: 'var(--text-secondary)' }}>
                        {formatNumber(stats.stats.total_commands_processed)} total
                    </div>
                </div>
            </div>

            {/* Memory Progress Bar */}
            <div className="mb-4">
                <div style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: '0.5rem'
                }}>
                    <span style={{ fontSize: '0.875rem', fontWeight: '500' }}>Memory Usage</span>
                    <span style={{ fontSize: '0.875rem', color: 'var(--text-secondary)' }}>
                        {memoryUsagePercent}%
                    </span>
                </div>
                <div style={{
                    height: '8px',
                    background: 'var(--bg-tertiary)',
                    borderRadius: '9999px',
                    overflow: 'hidden'
                }}>
                    <div style={{
                        width: `${memoryUsagePercent}%`,
                        height: '100%',
                        background: memoryUsagePercent > 80
                            ? 'var(--accent-error)'
                            : memoryUsagePercent > 60
                                ? 'var(--accent-warning)'
                                : 'var(--gradient-success)',
                        transition: 'width 0.3s'
                    }} />
                </div>
            </div>

            {/* Detailed Stats Grid */}
            <div className="grid grid-2 gap-3">
                <div>
                    <h5 style={{ fontSize: '0.875rem', marginBottom: '0.75rem', color: 'var(--text-secondary)' }}>
                        Memory Details
                    </h5>
                    <div style={{ fontSize: '0.875rem', lineHeight: '1.8' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span style={{ color: 'var(--text-tertiary)' }}>Peak:</span>
                            <span>{stats.memory.used_memory_peak_human}</span>
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span style={{ color: 'var(--text-tertiary)' }}>RSS:</span>
                            <span>{stats.memory.used_memory_rss_human}</span>
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span style={{ color: 'var(--text-tertiary)' }}>Fragmentation:</span>
                            <span>{stats.memory.mem_fragmentation_ratio.toFixed(2)}</span>
                        </div>
                    </div>
                </div>

                <div>
                    <h5 style={{ fontSize: '0.875rem', marginBottom: '0.75rem', color: 'var(--text-secondary)' }}>
                        Connections & Network
                    </h5>
                    <div style={{ fontSize: '0.875rem', lineHeight: '1.8' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span style={{ color: 'var(--text-tertiary)' }}>Connected Clients:</span>
                            <span>{stats.clients.connected_clients}</span>
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span style={{ color: 'var(--text-tertiary)' }}>Total Connections:</span>
                            <span>{formatNumber(stats.stats.total_connections_received)}</span>
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span style={{ color: 'var(--text-tertiary)' }}>Network In:</span>
                            <span>{formatBytes(stats.stats.total_net_input_bytes)}</span>
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span style={{ color: 'var(--text-tertiary)' }}>Network Out:</span>
                            <span>{formatBytes(stats.stats.total_net_output_bytes)}</span>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}
