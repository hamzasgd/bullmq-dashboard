import { useState, useEffect, useCallback } from 'react';
import { Users, UserPlus, Trash2, KeyRound } from 'lucide-react';
import { api } from '../utils/api';
import { useConfirm } from './ConfirmDialog';
import { useToast } from './Toast';
import { usePermissions } from '../utils/permissions';
import { formatRelativeTime } from '../utils/dateUtils';

const ROLE_HELP = {
    viewer: 'sees everything, changes nothing',
    operator: 'also retries, removes, pauses and cleans jobs and queues',
    admin: 'also manages connections, alerts, SLOs, users and the Prometheus token',
};

// Admin-only: local accounts, SSO accounts (created on first sign-in), roles.
export default function UsersPage() {
    const { me, isAdmin } = usePermissions();
    const [users, setUsers] = useState(null);
    const [error, setError] = useState(null);
    const [form, setForm] = useState({ username: '', password: '', role: 'viewer' });
    const { confirm } = useConfirm();
    const toast = useToast();

    const load = useCallback(async () => {
        try {
            setUsers(await api.getUsers());
            setError(null);
        } catch (err) {
            setError(err.message);
        }
    }, []);
    useEffect(() => { if (isAdmin) load(); }, [isAdmin, load]);

    const act = async (fn, message) => {
        try {
            await fn();
            toast.success(message);
            await load();
        } catch (err) {
            toast.error(err.message);
        }
    };

    const create = async (e) => {
        e.preventDefault();
        await act(() => api.createUser(form), `User ${form.username} created`);
        setForm({ username: '', password: '', role: 'viewer' });
    };

    const resetPassword = async (u) => {
        const password = window.prompt(`New password for ${u.username} (at least 8 characters). Their sessions will end.`);
        if (!password) return;
        await act(() => api.updateUser(u.id, { password }), 'Password changed');
    };

    const remove = async (u) => {
        const ok = await confirm({ title: 'Delete user', message: `Delete ${u.username}? Their audit history is kept.`, confirmText: 'Delete', type: 'danger' });
        if (ok) await act(() => api.deleteUser(u.id), 'User deleted');
    };

    if (!isAdmin) return <div className="card"><p>Only admins can manage users.</p></div>;

    return (
        <div>
            <h1 style={{ marginBottom: '1rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}><Users size={24} /> Users</h1>
            <div className="card mb-4">
                <h3 style={{ marginBottom: '0.75rem' }}>Roles</h3>
                <ul className="text-sm" style={{ margin: 0, paddingLeft: '1.2rem', color: 'var(--text-secondary)' }}>
                    {Object.entries(ROLE_HELP).map(([r, t]) => <li key={r}><strong>{r}</strong>: {t}</li>)}
                </ul>
                <p className="text-xs mt-2" style={{ color: 'var(--text-tertiary)' }}>
                    A read-only connection blocks every change to its Redis, whatever the role. Single sign-on accounts are created
                    the first time someone signs in; if role mapping is configured on the server, their role follows the identity provider.
                </p>
            </div>

            <form className="card mb-4" onSubmit={create}>
                <h3 style={{ marginBottom: '0.75rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}><UserPlus size={18} /> Add a user</h3>
                <div className="flex gap-2" style={{ flexWrap: 'wrap' }}>
                    <input className="form-input" style={{ flex: 1, minWidth: '160px' }} placeholder="username" autoComplete="off" value={form.username}
                        onChange={(e) => setForm({ ...form, username: e.target.value })} required />
                    <input className="form-input" style={{ flex: 1, minWidth: '160px' }} type="password" placeholder="password (8+ characters)" autoComplete="new-password"
                        value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required minLength={8} />
                    <select className="form-select" style={{ width: 'auto' }} value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })} aria-label="Role">
                        {Object.keys(ROLE_HELP).map((r) => <option key={r} value={r}>{r}</option>)}
                    </select>
                    <button type="submit" className="btn btn-primary">Add user</button>
                </div>
            </form>

            {error && <div className="alert alert-error">{error}</div>}
            {users && (
                <div className="card">
                    <table style={{ width: '100%', fontSize: '0.85rem', borderCollapse: 'collapse' }}>
                        <thead>
                            <tr>{['User', 'Sign-in', 'Role', 'Status', 'Last sign-in', ''].map((h) => (
                                <th key={h} style={{ textAlign: 'left', padding: '0.5rem', borderBottom: '1px solid var(--border-color)' }}>{h}</th>
                            ))}</tr>
                        </thead>
                        <tbody>
                            {users.map((u) => {
                                const self = u.id === me?.id;
                                return (
                                    <tr key={u.id} style={{ opacity: u.disabled ? 0.6 : 1 }}>
                                        <td style={{ padding: '0.5rem' }}>
                                            <strong>{u.username}</strong>{self && <span className="badge badge-info" style={{ marginLeft: '0.4rem' }}>you</span>}
                                            {u.displayName && u.displayName !== u.username && <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>{u.displayName}</div>}
                                        </td>
                                        <td style={{ padding: '0.5rem' }}>{u.authProvider === 'oidc' ? 'single sign-on' : 'password'}</td>
                                        <td style={{ padding: '0.5rem' }}>
                                            <select className="form-select" style={{ width: 'auto', padding: '0.25rem 0.5rem' }} value={u.role} aria-label={`Role of ${u.username}`}
                                                onChange={(e) => act(() => api.updateUser(u.id, { role: e.target.value }), `${u.username} is now ${e.target.value}`)}>
                                                {Object.keys(ROLE_HELP).map((r) => <option key={r} value={r}>{r}</option>)}
                                            </select>
                                        </td>
                                        <td style={{ padding: '0.5rem' }}>
                                            <label className="text-sm flex gap-1" style={{ alignItems: 'center' }}>
                                                <input type="checkbox" checked={!u.disabled} disabled={self}
                                                    onChange={(e) => act(() => api.updateUser(u.id, { disabled: !e.target.checked }), e.target.checked ? 'Account enabled' : 'Account disabled')} />
                                                {u.disabled ? 'disabled' : 'active'}
                                            </label>
                                        </td>
                                        <td style={{ padding: '0.5rem' }}>{u.lastLoginAt ? formatRelativeTime(u.lastLoginAt) : 'never'}</td>
                                        <td style={{ padding: '0.5rem' }}>
                                            <div className="flex gap-1">
                                                {u.authProvider === 'local' && (
                                                    <button type="button" className="btn btn-secondary btn-small" title="Set a new password" onClick={() => resetPassword(u)}><KeyRound size={14} /></button>
                                                )}
                                                {!self && <button type="button" className="btn btn-danger btn-small" title="Delete user" onClick={() => remove(u)}><Trash2 size={14} /></button>}
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
}
