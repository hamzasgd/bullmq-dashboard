import { CheckCircle, X, Pause, Play, Cable, Trash2, ListTodo, BarChart3 } from 'lucide-react';

export default function ActivityFeed({ activities = [] }) {
    const getEventIcon = (type) => {
        switch (type) {
            case 'job_completed': return CheckCircle;
            case 'job_failed': return X;
            case 'queue_paused': return Pause;
            case 'queue_resumed': return Play;
            case 'connection_added': return Cable;
            case 'connection_removed': return Trash2;
            default: return ListTodo;
        }
    };

    const getEventColor = (type) => {
        switch (type) {
            case 'job_completed': return 'var(--accent-success)';
            case 'job_failed': return 'var(--accent-error)';
            case 'queue_paused': return 'var(--accent-warning)';
            case 'queue_resumed': return 'var(--accent-success)';
            case 'connection_added': return 'var(--accent-info)';
            case 'connection_removed': return 'var(--text-tertiary)';
            default: return 'var(--text-secondary)';
        }
    };

    const formatTimestamp = (timestamp) => {
        const date = new Date(timestamp);
        const now = new Date();
        const diffMs = now - date;
        const diffMins = Math.floor(diffMs / 60000);
        const diffHours = Math.floor(diffMs / 3600000);
        const diffDays = Math.floor(diffMs / 86400000);

        if (diffMins < 1) return 'Just now';
        if (diffMins < 60) return `${diffMins}m ago`;
        if (diffHours < 24) return `${diffHours}h ago`;
        if (diffDays < 7) return `${diffDays}d ago`;
        return date.toLocaleDateString();
    };

    if (activities.length === 0) {
        return (
            <div className="card text-center">
                <div style={{ marginBottom: '1rem', opacity: 0.3, display: 'flex', justifyContent: 'center' }}>
                    <BarChart3 size={48} />
                </div>
                <h3 style={{ color: 'var(--text-secondary)' }}>No Recent Activity</h3>
                <p style={{ color: 'var(--text-tertiary)' }}>
                    Activity from your queues will appear here
                </p>
            </div>
        );
    }

    return (
        <div className="card">
            <h3 style={{ marginBottom: '1rem' }}>Recent activity</h3>

            <div className="activity-feed">
                {activities.map((activity, index) => (
                    <div
                        key={activity.id || index}
                        className="activity-item"
                        style={{
                            display: 'flex',
                            alignItems: 'start',
                            gap: '0.75rem',
                            padding: '0.55rem 0.75rem',
                            borderRadius: 'var(--radius-md)',
                            background: 'var(--tint-accent)',
                            border: '1px solid var(--border-color)',
                            marginBottom: index < activities.length - 1 ? '0.4rem' : 0,
                            transition: 'var(--transition)'
                        }}
                    >
                        <div
                            style={{
                                minWidth: '1.5rem',
                                color: getEventColor(activity.type),
                                display: 'flex',
                                alignItems: 'center'
                            }}
                        >
                            {(() => {
                                const IconComponent = getEventIcon(activity.type);
                                return <IconComponent size={24} />;
                            })()}
                        </div>

                        <div style={{ flex: 1, minWidth: 0 }}>
                            <div
                                style={{
                                    color: 'var(--text-primary)',
                                    marginBottom: '0.25rem',
                                    fontWeight: 500
                                }}
                            >
                                {activity.message}
                            </div>

                            <div className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
                                {activity.connection && (
                                    <span className="badge badge-primary">
                                        {activity.connection}
                                    </span>
                                )}
                                {activity.queue && (
                                    <span className="badge badge-info">
                                        {activity.queue}
                                    </span>
                                )}
                                <span className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                                    {formatTimestamp(activity.timestamp)}
                                </span>
                            </div>
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
}
