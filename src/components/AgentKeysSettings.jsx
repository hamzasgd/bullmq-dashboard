import { useState, useEffect, useCallback } from 'react';
import { Bot, Copy, KeyRound, Ban } from 'lucide-react';
import { api } from '../utils/api';
import { useConfirm } from './ConfirmDialog';
import { useToast } from './Toast';
import { formatTimestamp } from '../utils/dateUtils';
import { BASE } from '../utils/base';

// Keys that let an AI assistant read the queues through /mcp. Read-only: there
// is nothing an agent can change with one.
export default function AgentKeysSettings() {
    const [keys, setKeys] = useState(null);
    const [connections, setConnections] = useState([]);
    const [form, setForm] = useState({ name: '', expiresInDays: '90', limited: false, connectionIds: [], propose: false });
    const [created, setCreated] = useState(null);
    const [busy, setBusy] = useState(false);
    const { confirm } = useConfirm();
    const toast = useToast();
    const endpoint = `${window.location.origin}${BASE}/mcp`;

    const load = useCallback(() => api.getAgentKeys().then(setKeys).catch((err) => toast.error(err.message)), [toast]);
    useEffect(() => {
        load();
        api.getConnections().then((list) => setConnections(Array.isArray(list) ? list : [])).catch(() => {});
    }, [load]);

    const create = async (e) => {
        e.preventDefault();
        if (form.limited && form.connectionIds.length === 0) return toast.error('Pick at least one connection, or allow all');
        setBusy(true);
        try {
            const result = await api.createAgentKey({
                name: form.name,
                expiresInDays: form.expiresInDays === '' ? null : Number(form.expiresInDays),
                connectionIds: form.limited ? form.connectionIds : null,
                scope: form.propose ? 'propose' : 'read',
            });
            setCreated(result);
            setForm({ ...form, name: '' });
            load();
        } catch (err) {
            toast.error(err.message);
        } finally {
            setBusy(false);
        }
    };

    const revoke = async (k) => {
        const ok = await confirm({ title: 'Revoke key', message: `"${k.name}" stops working immediately. This cannot be undone.`, confirmText: 'Revoke', type: 'danger' });
        if (!ok) return;
        try {
            await api.revokeAgentKey(k.id);
            if (created?.id === k.id) setCreated(null);
            load();
        } catch (err) {
            toast.error(err.message);
        }
    };

    const toggleConnection = (id) => setForm((f) => ({
        ...f,
        connectionIds: f.connectionIds.includes(id) ? f.connectionIds.filter((x) => x !== id) : [...f.connectionIds, id],
    }));

    const copy = (text, label) => {
        navigator.clipboard.writeText(text);
        toast.success(`${label} copied`);
    };

    const nameOf = (id) => connections.find((c) => c.id === id)?.name ?? `#${id}`;
    const status = (k) => {
        if (k.revokedAt) return <span className="badge badge-error">revoked</span>;
        if (!k.active) return <span className="badge badge-warning">expired</span>;
        return <span className="badge badge-success">active</span>;
    };
    const command = `claude mcp add --transport http queues ${endpoint} --header "Authorization: Bearer ${created?.key || 'bma_...'}"`;

    return (
        <div className="card mb-4">
            <h3 style={{ marginBottom: '1rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <Bot size={20} /> AI agents
            </h3>
            <p className="text-sm mb-3" style={{ color: 'var(--text-tertiary)' }}>
                An AI assistant (Claude Code, Cursor, your own agent) can read your queues at <code>{endpoint}</code> with one of these keys.
                A key can find failure causes, see why a queue is stuck and inspect jobs. It can never retry, remove or pause anything by itself; at most it may ask, and a person decides on the Approvals page.
                Emails, names, addresses and other private fields in job data are hidden from it, and every call is written to the audit log.
            </p>

            <form onSubmit={create} className="mb-3">
                <div className="flex gap-2" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
                    <input className="form-input" style={{ flex: 1, minWidth: '180px' }} placeholder="Name, e.g. Claude on my laptop" maxLength={60}
                        value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} aria-label="Key name" required />
                    <select className="form-select" style={{ width: 'auto' }} value={form.expiresInDays} aria-label="Expires"
                        onChange={(e) => setForm({ ...form, expiresInDays: e.target.value })}>
                        <option value="7">Expires in 7 days</option>
                        <option value="30">Expires in 30 days</option>
                        <option value="90">Expires in 90 days</option>
                        <option value="365">Expires in 1 year</option>
                        <option value="">Never expires</option>
                    </select>
                    <button type="submit" className="btn btn-primary btn-small" disabled={busy}><KeyRound size={14} /> Create key</button>
                </div>
                <div className="text-sm" style={{ marginTop: '0.6rem' }}>
                    <label style={{ display: 'inline-flex', gap: '0.4rem', alignItems: 'center' }}>
                        <input type="checkbox" checked={form.propose} onChange={(e) => setForm({ ...form, propose: e.target.checked })} />
                        May ask for actions (retry, delete, pause, resume). Each one waits on the Approvals page until a person approves it.
                    </label>
                </div>
                {connections.length > 1 && (
                    <div className="text-sm" style={{ marginTop: '0.6rem' }}>
                        <label style={{ display: 'inline-flex', gap: '0.4rem', alignItems: 'center' }}>
                            <input type="checkbox" checked={form.limited} onChange={(e) => setForm({ ...form, limited: e.target.checked })} />
                            Only some connections
                        </label>
                        {form.limited && (
                            <div className="flex gap-2" style={{ flexWrap: 'wrap', marginTop: '0.4rem' }}>
                                {connections.map((c) => (
                                    <label key={c.id} style={{ display: 'inline-flex', gap: '0.35rem', alignItems: 'center' }}>
                                        <input type="checkbox" checked={form.connectionIds.includes(c.id)} onChange={() => toggleConnection(c.id)} />
                                        {c.name}
                                    </label>
                                ))}
                            </div>
                        )}
                    </div>
                )}
            </form>

            {created && (
                <div className="alert alert-info mb-3">
                    <div className="text-sm mb-2">Copy this key now. Only a hash is stored, so it will not be shown again.</div>
                    <div className="flex gap-2 mb-2" style={{ alignItems: 'center' }}>
                        <code style={{ wordBreak: 'break-all' }}>{created.key}</code>
                        <button type="button" className="btn btn-secondary btn-small" onClick={() => copy(created.key, 'Key')} aria-label="Copy key"><Copy size={14} /></button>
                    </div>
                    <div className="flex gap-2 mb-1" style={{ alignItems: 'center' }}>
                        <span className="text-xs" style={{ color: 'var(--text-tertiary)' }}>Connect Claude Code</span>
                        <button type="button" className="btn btn-secondary btn-small" onClick={() => copy(command, 'Command')}><Copy size={14} /> Copy</button>
                    </div>
                    <pre style={{ background: 'var(--bg-tertiary)', padding: '0.6rem', borderRadius: '6px', fontSize: '0.8125rem', overflow: 'auto', margin: 0 }}>{command}</pre>
                </div>
            )}

            {!keys ? (
                <p className="text-sm" style={{ color: 'var(--text-tertiary)' }}>Loading…</p>
            ) : keys.length === 0 ? (
                <p className="text-sm" style={{ color: 'var(--text-tertiary)' }}>No keys yet. Until you create one, the endpoint refuses everyone.</p>
            ) : (
                <div className="table-container">
                    <table className="data-table">
                        <thead>
                            <tr><th>Name</th><th>Key</th><th>Can read</th><th>Can</th><th>Status</th><th>Expires</th><th>Last used</th><th /></tr>
                        </thead>
                        <tbody>
                            {keys.map((k) => (
                                <tr key={k.id}>
                                    <td>{k.name}</td>
                                    <td><code>bma_…{k.hint}</code></td>
                                    <td>{k.connectionIds === null ? 'All connections' : k.connectionIds.map(nameOf).join(', ') || 'Nothing'}</td>
                                    <td>{k.scope === 'propose' ? 'Look, and ask for actions' : 'Look only'}</td>
                                    <td>{status(k)}</td>
                                    <td>{k.expiresAt ? formatTimestamp(k.expiresAt) : 'Never'}</td>
                                    <td>{k.lastUsedAt ? formatTimestamp(k.lastUsedAt) : 'Never'}</td>
                                    <td style={{ textAlign: 'right' }}>
                                        {!k.revokedAt && (
                                            <button type="button" className="btn btn-secondary btn-small" onClick={() => revoke(k)}><Ban size={14} /> Revoke</button>
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
}
