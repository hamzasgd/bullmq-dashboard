import { Link, useLocation } from 'react-router-dom';
import { useState, useEffect } from 'react';
import { usePermissions } from '../utils/permissions';
import { Home, Cable, Settings, User, Users, ShieldCheck, ChevronLeft, ChevronRight, Menu, X } from 'lucide-react';
import { api } from '../utils/api';

export default function Sidebar({ onLogout, username = 'Admin', collapsed = false, onToggleCollapsed }) {
    const location = useLocation();
    // Controlled by the layout so the content area moves with it.
    const isCollapsed = collapsed;
    const [mobileOpen, setMobileOpen] = useState(false);

    const { isAdmin, role } = usePermissions();
    // How many agent requests wait for a person. Quietly zero if it cannot be read.
    const [waiting, setWaiting] = useState(0);
    useEffect(() => {
        const read = () => api.getAgentRequestCount().then((r) => setWaiting(r.pending || 0)).catch(() => {});
        read();
        const timer = setInterval(read, 30000);
        window.addEventListener('agent-requests-changed', read);
        return () => { clearInterval(timer); window.removeEventListener('agent-requests-changed', read); };
    }, []);
    const navItems = [
        { path: '/home', icon: Home, label: 'Home' },
        { path: '/connections', icon: Cable, label: 'Connections' },
        { path: '/approvals', icon: ShieldCheck, label: 'Approvals', count: waiting },
        { path: '/settings', icon: Settings, label: 'Settings' },
        ...(isAdmin ? [{ path: '/users', icon: Users, label: 'Users' }] : []),
        { path: '/profile', icon: User, label: 'Profile' },
    ];

    const isActive = (path) => {
        if (path === '/home') {
            return location.pathname === '/' || location.pathname === '/home';
        }
        return location.pathname.startsWith(path);
    };

    // Close the mobile drawer whenever the route changes.
    useEffect(() => {
        setMobileOpen(false);
    }, [location.pathname]);

    return (
        <>
            {/* Mobile hamburger (hidden on desktop via CSS) */}
            <button
                className="mobile-menu-btn"
                aria-label="Open navigation menu"
                aria-expanded={mobileOpen}
                aria-controls="primary-sidebar"
                onClick={() => setMobileOpen(true)}
            >
                <Menu size={22} />
            </button>

            {/* Backdrop for the mobile drawer */}
            <div
                className={`sidebar-overlay ${mobileOpen ? 'visible' : ''}`}
                onClick={() => setMobileOpen(false)}
                aria-hidden="true"
            />

            <nav
                id="primary-sidebar"
                className={`sidebar ${isCollapsed ? 'collapsed' : ''} ${mobileOpen ? 'mobile-open' : ''}`}
                aria-label="Primary"
            >
                {/* Logo/Branding */}
                <div className="sidebar-header">
                    <Link to="/home" className="brand" aria-label="BullMQ Dashboard, home">
                        <span className="brand-mark" aria-hidden="true" />
                        <span className="brand-name">BullMQ</span>
                        <span className="brand-sub">Dashboard</span>
                    </Link>
                    {/* Close button, only meaningful on mobile */}
                    <button
                        className="sidebar-mobile-close"
                        aria-label="Close navigation menu"
                        onClick={() => setMobileOpen(false)}
                        style={{
                            display: mobileOpen ? 'inline-flex' : 'none',
                            marginLeft: 'auto',
                            background: 'none',
                            border: 'none',
                            color: 'var(--text-secondary)',
                            cursor: 'pointer'
                        }}
                    >
                        <X size={20} />
                    </button>
                </div>

                {/* Navigation */}
                <div className="sidebar-nav">
                    {navItems.map((item) => {
                        const IconComponent = item.icon;
                        const active = isActive(item.path);
                        return (
                            <Link
                                key={item.path}
                                to={item.path}
                                className={`sidebar-item ${active ? 'active' : ''}`}
                                title={isCollapsed ? `${item.label}${item.count ? ` (${item.count} waiting)` : ''}` : ''}
                                aria-current={active ? 'page' : undefined}
                            >
                                <span className="sidebar-item-icon">
                                    <IconComponent size={20} />
                                </span>
                                {!isCollapsed && <span className="sidebar-item-label">{item.label}</span>}
                                {item.count > 0 && (
                                    <span className="badge badge-warning" style={{ marginLeft: 'auto' }} aria-label={`${item.count} waiting`}>{item.count}</span>
                                )}
                            </Link>
                        );
                    })}
                </div>

                {/* Spacer */}
                <div style={{ flex: 1 }}></div>

                {/* User Info & Controls */}
                <div className="sidebar-footer">
                    {/* Collapse Toggle */}
                    <button
                        className="sidebar-collapse-btn"
                        onClick={onToggleCollapsed}
                        aria-label={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                        title={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                    >
                        {isCollapsed ? <ChevronRight size={20} /> : <ChevronLeft size={20} />}
                    </button>

                    {/* User Info */}
                    <div className="sidebar-user">
                        <div className="sidebar-user-avatar" aria-hidden="true">
                            {username.charAt(0).toUpperCase()}
                        </div>
                        {!isCollapsed && (
                            <div className="sidebar-user-info">
                                <div className="sidebar-user-name">{username}</div>
                                {role && <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>{role}</div>}
                                <button
                                    className="sidebar-logout-btn"
                                    onClick={onLogout}
                                >
                                    Logout
                                </button>
                            </div>
                        )}
                    </div>
                </div>
            </nav>
        </>
    );
}
