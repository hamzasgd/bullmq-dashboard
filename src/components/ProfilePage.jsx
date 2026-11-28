import { User, Lock, KeyRound, LogOut } from 'lucide-react';
import { useState, useEffect } from 'react';
import { useToast } from './Toast';
import { useConfirm } from './ConfirmDialog';
import { api } from '../utils/api';
import { formatTimestamp } from '../utils/dateUtils';

export default function ProfilePage() {
    const toast = useToast();
    const { confirm } = useConfirm();
    const [passwordForm, setPasswordForm] = useState({
        currentPassword: '',
        newPassword: '',
        confirmPassword: ''
    });
    const [isChangingPassword, setIsChangingPassword] = useState(false);
    const [sessions, setSessions] = useState([]);
    const [loadingSessions, setLoadingSessions] = useState(true);

    // The signed-in account, from the server.
    const [user, setUser] = useState(null);
    useEffect(() => {
        api.getMe().then(setUser).catch(() => toast.error('Could not load your account'));
    }, [toast]);

    // Load sessions on mount
    useEffect(() => {
        loadSessions();
    }, []);

    const loadSessions = async () => {
        try {
            setLoadingSessions(true);
            const data = await api.getSessions();
            setSessions(data.sessions || []);
        } catch (err) {
            toast.error('Failed to load sessions');
            console.error(err);
        } finally {
            setLoadingSessions(false);
        }
    };

    const handleDeleteSession = async (sessionId) => {
        try {
            await api.deleteSession(sessionId);
            toast.success('Session logged out');
            // Reload sessions
            loadSessions();
        } catch (err) {
            toast.error('Failed to logout session');
        }
    };

    const handlePasswordChange = async (e) => {
        e.preventDefault();

        if (passwordForm.newPassword !== passwordForm.confirmPassword) {
            toast.error('New passwords do not match');
            return;
        }

        if (passwordForm.newPassword.length < 8) {
            toast.error('Password must be at least 8 characters');
            return;
        }

        setIsChangingPassword(true);
        try {
            await api.changePassword(passwordForm.currentPassword, passwordForm.newPassword);
            toast.success('Password changed');
            setPasswordForm({
                currentPassword: '',
                newPassword: '',
                confirmPassword: ''
            });
        } catch (err) {
            toast.error(err.message || 'Failed to change password');
        } finally {
            setIsChangingPassword(false);
        }
    };

    const handleLogoutAllSessions = async () => {
        const confirmed = await confirm({
            title: 'Logout All Sessions',
            message: 'This will log you out from all devices except this one. Continue?',
            confirmText: 'Logout All',
            cancelText: 'Cancel',
            type: 'warning'
        });

        if (!confirmed) return;

        try {
            const result = await api.deleteAllOtherSessions();
            toast.success(result.message || 'All other sessions logged out');
            loadSessions();
        } catch (err) {
            toast.error('Failed to logout other sessions');
        }
    };

    return (
        <div>
            <div className="mb-4">
                <h1 style={{ marginBottom: '0.5rem' }}>Profile</h1>
                <p className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
                    Manage your account and security settings
                </p>
            </div>

            {/* Account */}
            <div className="card mb-4">
                <h3 style={{ marginBottom: '1rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}><User size={20} aria-hidden="true" /> Account</h3>
                {!user ? (
                    <p className="text-sm" style={{ color: 'var(--text-tertiary)' }}>Loading…</p>
                ) : (
                    <dl className="grid grid-2" style={{ margin: 0, rowGap: '1rem' }}>
                        {[
                            ['Username', user.username],
                            ['Role', user.role],
                            ['Signs in with', user.authProvider === 'oidc' ? 'Single sign-on' : 'Password'],
                            user.email && ['Email', user.email],
                            user.displayName && user.displayName !== user.username && ['Name', user.displayName],
                            ['Last sign-in', user.lastLoginAt ? formatTimestamp(user.lastLoginAt) : 'Never'],
                        ].filter(Boolean).map(([label, value]) => (
                            <div key={label}>
                                <dt className="text-xs" style={{ color: 'var(--text-tertiary)' }}>{label}</dt>
                                <dd style={{ margin: 0, textTransform: label === 'Role' ? 'capitalize' : 'none' }}>{value}</dd>
                            </div>
                        ))}
                    </dl>
                )}
            </div>

            {/* Change Password (password accounts only) */}
            {user?.authProvider !== 'oidc' && (
            <div className="card mb-4">
                <h3 style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <KeyRound size={20} /> Change Password
                </h3>

                <form onSubmit={handlePasswordChange}>
                    <div className="form-group">
                        <label className="form-label">Current Password</label>
                        <input
                            type="password"
                            className="form-input"
                            value={passwordForm.currentPassword}
                            onChange={(e) => setPasswordForm({ ...passwordForm, currentPassword: e.target.value })}
                            required
                        />
                    </div>

                    <div className="grid grid-2">
                        <div className="form-group">
                            <label className="form-label">New Password</label>
                            <input
                                type="password"
                                className="form-input"
                                value={passwordForm.newPassword}
                                onChange={(e) => setPasswordForm({ ...passwordForm, newPassword: e.target.value })}
                                required
                                minLength={6}
                            />
                        </div>

                        <div className="form-group">
                            <label className="form-label">Confirm New Password</label>
                            <input
                                type="password"
                                className="form-input"
                                value={passwordForm.confirmPassword}
                                onChange={(e) => setPasswordForm({ ...passwordForm, confirmPassword: e.target.value })}
                                required
                                minLength={6}
                            />
                        </div>
                    </div>

                    <button
                        type="submit"
                        className="btn btn-primary"
                        disabled={isChangingPassword}
                    >
                        {isChangingPassword ? 'Changing...' : 'Change Password'}
                    </button>
                </form>
            </div>
            )}

            {/* Session Management */}
            <div className="card mb-4">
                <h3 style={{ marginBottom: '1.5rem' }}><Lock size={20} /> Session Management</h3>
                <p className="text-sm mb-3" style={{ color: 'var(--text-tertiary)' }}>
                    Manage your active sessions across different devices
                </p>

                {loadingSessions ? (
                    <div className="text-center" style={{ padding: '2rem' }}>
                        <div className="spinner"></div>
                    </div>
                ) : sessions.length === 0 ? (
                    <p style={{ color: 'var(--text-tertiary)', padding: '1rem', textAlign: 'center' }}>
                        No active sessions found
                    </p>
                ) : (
                    <div className="flex flex-col gap-2">
                        {sessions.map((session) => (
                            <div
                                key={session.sessionId}
                                className="card"
                                style={{
                                    background: session.isCurrent ? 'var(--tint-accent)' : 'transparent',
                                    border: session.isCurrent ? '1px solid var(--accent-primary)' : '1px solid var(--border-color)',
                                    padding: '1rem'
                                }}
                            >
                                <div className="flex justify-between items-start">
                                    <div className="flex gap-2 items-start" style={{ flex: 1 }}>
                                        <div style={{ fontSize: '1.5rem' }}>{session.deviceIcon}</div>
                                        <div style={{ flex: 1 }}>
                                            <div className="flex items-center gap-2" style={{ marginBottom: '0.25rem' }}>
                                                <span style={{ fontWeight: 600 }}>{session.deviceName}</span>
                                                {session.isCurrent && (
                                                    <span className="badge badge-primary" style={{ fontSize: '0.8125rem' }}>Current</span>
                                                )}
                                            </div>
                                            <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                                                {session.browser} · {session.osName} · {session.location}
                                            </div>
                                            <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                                                Last active: {session.lastActivityRelative}
                                            </div>
                                        </div>
                                    </div>
                                    {!session.isCurrent && (
                                        <button
                                            className="btn btn-secondary btn-small"
                                            onClick={() => handleDeleteSession(session.sessionId)}
                                        >
                                            Logout
                                        </button>
                                    )}
                                </div>
                            </div>
                        ))}
                    </div>
                )}

                {sessions.length > 1 && (
                    <div className="flex gap-2 mt-3">
                        <button className="btn btn-secondary" onClick={handleLogoutAllSessions} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                            <LogOut size={16} /> Logout All Other Sessions
                        </button>
                    </div>
                )}
            </div>

        </div>
    );
}
