import { useState, useEffect } from 'react';
import { Routes, Route, useNavigate } from 'react-router-dom';
import Sidebar from './Sidebar';
import Breadcrumb from './Breadcrumb';
import HomePage from './HomePage';
import ConnectionList from './ConnectionList';
import ConnectionDetailPage from './ConnectionDetailPage';
import QueueBrowser from './QueueBrowser';
import SettingsPage from './SettingsPage';
import ProfilePage from './ProfilePage';
import UsersPage from './UsersPage';
import ApprovalsPage from './ApprovalsPage';
import { useConfirm } from './ConfirmDialog';
import { getCurrentUser } from '../utils/api';
import { BreadcrumbProvider } from '../utils/breadcrumbs';

// Remembered per browser; the Settings page sets the default.
const initialCollapsed = () => {
    const saved = localStorage.getItem('sidebarCollapsed');
    if (saved !== null) return saved === 'true';
    try { return Boolean(JSON.parse(localStorage.getItem('appSettings') || '{}').sidebarCollapsed); } catch { return false; }
};

export default function Dashboard({ onLogout }) {
    const navigate = useNavigate();
    const { confirm } = useConfirm();
    const currentUser = getCurrentUser();
    const [collapsed, setCollapsed] = useState(initialCollapsed);
    useEffect(() => { localStorage.setItem('sidebarCollapsed', String(collapsed)); }, [collapsed]);

    const handleLogoutClick = async () => {
        const confirmed = await confirm({
            title: 'Logout',
            message: 'Are you sure you want to logout?',
            confirmText: 'Logout',
            cancelText: 'Cancel',
            type: 'warning'
        });

        if (confirmed) {
            onLogout();
            navigate('/login');
        }
    };

    return (
        <BreadcrumbProvider>
        <div className="app-layout">
            <Sidebar
                onLogout={handleLogoutClick}
                username={currentUser?.username || 'User'}
                collapsed={collapsed}
                onToggleCollapsed={() => setCollapsed((c) => !c)}
            />

            <div className={`app-content ${collapsed ? 'sidebar-collapsed' : ''}`}>
                <Breadcrumb />

                <main className="container">
                    <Routes>
                        <Route path="/" element={<HomePage />} />
                        <Route path="/home" element={<HomePage />} />
                        <Route path="/connections" element={<ConnectionList />} />
                        <Route path="/connections/:id/queues/:queueName" element={<ConnectionDetailPage />} />
                        <Route path="/connections/:id/:tab?" element={<ConnectionDetailPage />} />
                        <Route path="/queues" element={<QueueBrowser />} />
                        <Route path="/settings" element={<SettingsPage />} />
                        <Route path="/profile" element={<ProfilePage />} />
                        <Route path="/users" element={<UsersPage />} />
                        <Route path="/approvals" element={<ApprovalsPage />} />
                    </Routes>
                </main>
            </div>
        </div>
        </BreadcrumbProvider>
    );
}
