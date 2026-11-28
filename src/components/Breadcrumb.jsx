import { Link, useLocation } from 'react-router-dom';
import { Home } from 'lucide-react';
import { useBreadcrumbLabels } from '../utils/breadcrumbs';

// Fixed labels for route segments; anything else is an id or a queue name,
// shown as the page reported it (useBreadcrumbLabel) or as-is.
const SEGMENT_LABELS = {
    connections: 'Connections',
    settings: 'Settings',
    profile: 'Profile',
    users: 'Users',
    approvals: 'Approvals',
    queues: 'Queues',
    overview: 'Overview',
    'all-jobs': 'All jobs',
    throughput: 'Throughput',
    stats: 'Redis stats',
    slos: 'SLOs',
    alerts: 'Alerts',
};

export default function Breadcrumb() {
    const location = useLocation();
    const labels = useBreadcrumbLabels();
    const segments = location.pathname.split('/').filter(Boolean).map((s) => {
        try { return decodeURIComponent(s); } catch { return s; }
    });

    if (segments.length === 0 || (segments.length === 1 && segments[0] === 'home')) {
        return <div className="breadcrumb" aria-hidden="true" />;
    }

    return (
        <nav className="breadcrumb" aria-label="Breadcrumb">
            <Link to="/home" className="breadcrumb-item" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                <Home size={14} aria-hidden="true" /> Home
            </Link>
            {segments.map((segment, index) => {
                if (segment === 'home') return null;
                const path = `/${segments.slice(0, index + 1).map(encodeURIComponent).join('/')}`;
                const isLast = index === segments.length - 1;
                const label = labels[segment] || SEGMENT_LABELS[segment] || segment;
                return (
                    <span key={path} className="breadcrumb-item-wrapper">
                        <span className="breadcrumb-separator" aria-hidden="true">/</span>
                        {isLast ? (
                            <span className="breadcrumb-item active" aria-current="page">{label}</span>
                        ) : (
                            <Link to={path} className="breadcrumb-item">{label}</Link>
                        )}
                    </span>
                );
            })}
        </nav>
    );
}
