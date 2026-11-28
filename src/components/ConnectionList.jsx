import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../utils/api';
import { usePermissions } from '../utils/permissions';
import { useConfirm } from './ConfirmDialog';
import { useToast } from './Toast';
import { Plus, BarChart3, Search, Edit, Trash2, Lock, AlertTriangle, X, Terminal, Upload } from 'lucide-react';

// Secrets are write-only: the API never returns them, so these always start
// blank. Leaving one blank on edit keeps whatever is already stored.
const EMPTY_FORM = {
    name: '',
    host: 'localhost',
    port: 6379,
    password: '',
    database: 0,
    tls: false,
    tls_cert: '',
    tls_key: '',
    tls_ca: '',
    ssh_enabled: false,
    ssh_host: '',
    ssh_port: 22,
    ssh_username: '',
    ssh_auth_method: 'password',
    ssh_password: '',
    ssh_private_key: '',
    ssh_passphrase: '',
    ssh_agent_sock: '',
    ssh_host_fingerprint: '',
    // BullMQ key prefix; blank = BullMQ's default "bull".
    key_prefix: '',
    // Blocks every change to this Redis from the dashboard, for every role.
    read_only: false,
};

// One line describing what a connection test found, e.g.
// "BullMQ queues found under: bull (12), myapp (3)".
function describeDetected(result, prefix) {
    const found = (result?.prefixes || []).filter((p) => p.bullmq);
    const wanted = prefix || 'bull';
    if (found.length === 0) {
        return { ok: false, text: result?.error ? `Couldn't scan for queues: ${result.error}` : 'No BullMQ queues found on this Redis database.' };
    }
    const list = found.map((p) => `${p.prefix} (${p.queues})`).join(', ');
    const partial = result.partial ? ' (scan stopped early; there may be more)' : '';
    const hit = found.some((p) => p.prefix === wanted);
    return {
        ok: hit,
        text: hit
            ? `BullMQ queues found under: ${list}${partial}`
            : `No queues under prefix "${wanted}". Found: ${list}${partial}`,
    };
}

export default function ConnectionList() {
    const { isAdmin, refresh: refreshPermissions } = usePermissions();
    const navigate = useNavigate();
    const [connections, setConnections] = useState([]);
    const [showModal, setShowModal] = useState(false);
    const [editingId, setEditingId] = useState(null);
    const [formData, setFormData] = useState(EMPTY_FORM);
    // Which secrets the server already has, so the UI can say so without
    // ever receiving the values.
    const [storedSecrets, setStoredSecrets] = useState({});
    const [testingForm, setTestingForm] = useState(false);
    // Prefixes found by the last "Test connection" in the form.
    const [detected, setDetected] = useState(null);
    const keyFileRef = useRef(null);
    const [testing, setTesting] = useState({});
    const [error, setError] = useState('');
    const { confirm } = useConfirm();
    const toast = useToast();

    useEffect(() => {
        loadConnections();
    }, []);

    const loadConnections = async () => {
        try {
            const data = await api.getConnections();
            setConnections(Array.isArray(data) ? data : []);
        } catch (err) {
            setError('Failed to load connections');
        }
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        try {
            if (editingId) {
                await api.updateConnection(editingId, formData);
                toast.success('Connection updated successfully');
            } else {
                await api.createConnection(formData);
                toast.success('Connection added successfully');
            }
            setShowModal(false);
            resetForm();
            loadConnections();
            // Read-only may have changed: re-read it for every view.
            refreshPermissions();
        } catch (err) {
            toast.error(`Failed to save connection: ${err.message}`);
        }
    };

    const handleDelete = async (id) => {
        const confirmed = await confirm({
            title: 'Delete Connection',
            message: 'Are you sure you want to delete this connection?',
            confirmText: 'Delete',
            cancelText: 'Cancel',
            type: 'danger'
        });

        if (!confirmed) return;

        try {
            await api.deleteConnection(id);
            toast.success('Connection deleted successfully');
            loadConnections();
        } catch (err) {
            toast.error('Failed to delete connection');
        }
    };

    const handleTest = async (id) => {
        setTesting({ ...testing, [id]: true });
        try {
            const result = await api.testConnection(id);
            if (result.success) {
                const conn = connections.find((c) => c.id === id);
                const summary = describeDetected(result, conn?.key_prefix);
                if (summary.ok) toast.success(`Connection successful. ${summary.text}`);
                else toast.warning(`Connected, but: ${summary.text}`);
            } else {
                toast.error(result.error || 'Connection failed');
            }
        } catch (err) {
            toast.error(`Connection failed: ${err.message}`);
        } finally {
            setTesting({ ...testing, [id]: false });
        }
    };

    const handleTestForm = async () => {
        setTestingForm(true);
        try {
            // Send the id when editing so the server can fall back to stored
            // secrets for any field left blank.
            const result = await api.testConnectionConfig({ ...formData, id: editingId });
            if (result.success) {
                setDetected(result);
                toast.success('Connection successful!');
            } else {
                setDetected(null);
                toast.error(result.error || 'Connection failed');
            }
        } catch (err) {
            toast.error(`Connection failed: ${err.message}`);
        } finally {
            setTestingForm(false);
        }
    };

    // Reads a private key file in the browser and keeps only its text; the file
    // itself is never uploaded, the key is saved (encrypted) with the connection.
    const handleKeyFile = async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;

        try {
            const text = await file.text();
            if (!text.includes('PRIVATE KEY')) {
                toast.error('That file does not look like an OpenSSH/PEM private key');
                return;
            }
            setFormData((prev) => ({ ...prev, ssh_private_key: text }));
            toast.success(`Loaded key from ${file.name}`);
        } catch (err) {
            toast.error('Failed to read key file');
        } finally {
            if (keyFileRef.current) keyFileRef.current.value = '';
        }
    };

    const resetForm = () => {
        setFormData(EMPTY_FORM);
        setDetected(null);
        setStoredSecrets({});
        setEditingId(null);
        setError('');
    };

    const openEditModal = (connection) => {
        setFormData({
            ...EMPTY_FORM,
            name: connection.name,
            host: connection.host,
            port: connection.port,
            database: connection.database,
            tls: connection.tls === 1,
            ssh_enabled: connection.ssh_enabled === 1,
            ssh_host: connection.ssh_host || '',
            ssh_port: connection.ssh_port || 22,
            ssh_username: connection.ssh_username || '',
            ssh_auth_method: connection.ssh_auth_method || 'password',
            ssh_agent_sock: connection.ssh_agent_sock || '',
            ssh_host_fingerprint: connection.ssh_host_fingerprint || '',
            key_prefix: connection.key_prefix || '',
            read_only: connection.read_only === 1,
        });
        setDetected(null);
        setStoredSecrets({
            password: connection.has_password === 1,
            ssh_password: connection.has_ssh_password === 1,
            ssh_private_key: connection.has_ssh_private_key === 1,
            ssh_passphrase: connection.has_ssh_passphrase === 1,
        });
        setEditingId(connection.id);
        setShowModal(true);
    };

    const secretPlaceholder = (field, fallback) => (
        storedSecrets[field] ? 'Stored — leave blank to keep' : fallback
    );

    return (
        <div>
            <div className="flex justify-between items-center mb-4">
                <div>
                    <h2>Redis Connections</h2>
                    <p className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
                        Manage your Redis database connections
                    </p>
                </div>
                {isAdmin && <button
                    onClick={() => setShowModal(true)}
                    className="btn btn-primary"
                    style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                >
                    <Plus size={18} /> Add Connection
                </button>}
            </div>

            {error && (
                <div className="alert alert-error mb-3" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <AlertTriangle size={18} />
                    {error}
                </div>
            )}

            {connections.length === 0 ? (
                <div className="card text-center">
                    <h3 style={{ color: 'var(--text-secondary)' }}>No Connections</h3>
                    <p style={{ color: 'var(--text-tertiary)' }}>
                        Add your first Redis connection to get started
                    </p>
                </div>
            ) : (
                <div className="grid grid-2">
                    {connections.map((conn) => (
                        <div key={conn.id} className="card">
                            <div className="flex justify-between items-start mb-2">
                                <div>
                                    <h3 style={{ margin: 0, marginBottom: '0.5rem' }}>{conn.name}</h3>
                                    <div className="flex gap-1" style={{ flexWrap: 'wrap' }}>
                                        <span className="badge badge-primary">
                                            {conn.host}:{conn.port}
                                        </span>
                                        <span className="badge badge-info">DB {conn.database}</span>
                                        {conn.key_prefix && (
                                            <span className="badge badge-primary" title="BullMQ key prefix">prefix {conn.key_prefix}</span>
                                        )}
                                        {conn.read_only === 1 && (
                                            <span className="badge badge-warning" title="Nothing in this Redis can be changed from the dashboard">read-only</span>
                                        )}
                                        {conn.ssh_enabled === 1 && (
                                            <span
                                                className="badge badge-warning"
                                                style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}
                                                title={`SSH tunnel via ${conn.ssh_username}@${conn.ssh_host}:${conn.ssh_port}`}
                                            >
                                                <Terminal size={14} /> SSH
                                            </span>
                                        )}
                                        {conn.tls === 1 && (
                                            <span className="badge badge-success" style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                                                <Lock size={14} /> TLS
                                            </span>
                                        )}
                                    </div>
                                </div>
                            </div>

                            <div className="flex gap-1 mt-3">
                                <button
                                    onClick={() => navigate(`/connections/${conn.id}/overview`)}
                                    className="btn btn-primary btn-small"
                                    style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                                >
                                    <BarChart3 size={16} /> View Details
                                </button>
                                <button
                                    onClick={() => handleTest(conn.id)}
                                    className="btn btn-secondary btn-small"
                                    disabled={testing[conn.id]}
                                    style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                                >
                                    {testing[conn.id] ? 'Testing...' : <><Search size={16} /> Test</>}
                                </button>
                                {isAdmin && <>
                                <button
                                    onClick={() => openEditModal(conn)}
                                    className="btn btn-secondary btn-small"
                                    style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                                >
                                    <Edit size={16} /> Edit
                                </button>
                                <button
                                    onClick={() => handleDelete(conn.id)}
                                    className="btn btn-danger btn-small"
                                    style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                                >
                                    <Trash2 size={16} /> Delete
                                </button>
                                </>}
                            </div>
                        </div>
                    ))}
                </div>
            )}

            {/* Modal */}
            {showModal && (
                <div className="modal-overlay" onClick={() => { setShowModal(false); resetForm(); }}>
                    <div className="modal" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <h3 className="modal-title">
                                {editingId ? 'Edit Connection' : 'Add Connection'}
                            </h3>
                            <button
                                className="modal-close"
                                onClick={() => { setShowModal(false); resetForm(); }}
                            >
                                <X size={20} />
                            </button>
                        </div>

                        <form onSubmit={handleSubmit}>
                            <div className="form-group">
                                <label className="form-label" htmlFor="conn-name">Connection Name</label>
                                <input
                                    id="conn-name"
                                    type="text"
                                    className="form-input"
                                    value={formData.name}
                                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                                    placeholder="My Redis Server"
                                    required
                                />
                            </div>

                            <div className="grid grid-2">
                                <div className="form-group">
                                    <label className="form-label" htmlFor="conn-host">Host</label>
                                    <input
                                        id="conn-host"
                                        type="text"
                                        className="form-input"
                                        value={formData.host}
                                        onChange={(e) => setFormData({ ...formData, host: e.target.value })}
                                        placeholder="localhost"
                                        required
                                    />
                                </div>

                                <div className="form-group">
                                    <label className="form-label" htmlFor="conn-port">Port</label>
                                    <input
                                        id="conn-port"
                                        type="number"
                                        className="form-input"
                                        value={formData.port}
                                        onChange={(e) => setFormData({ ...formData, port: parseInt(e.target.value) })}
                                        required
                                    />
                                </div>
                            </div>

                            <div className="grid grid-2">
                                <div className="form-group">
                                    <label className="form-label" htmlFor="conn-password">Password (optional)</label>
                                    <input
                                        id="conn-password"
                                        type="password"
                                        autoComplete="off"
                                        className="form-input"
                                        value={formData.password}
                                        onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                                        placeholder="Leave empty if no password"
                                    />
                                </div>

                                <div className="form-group">
                                    <label className="form-label" htmlFor="conn-database">Database</label>
                                    <input
                                        id="conn-database"
                                        type="number"
                                        className="form-input"
                                        value={formData.database}
                                        onChange={(e) => setFormData({ ...formData, database: parseInt(e.target.value) })}
                                    />
                                </div>
                            </div>

                            <div className="form-group">
                                <label className="flex gap-2" style={{ alignItems: 'center', cursor: 'pointer' }}>
                                    <input
                                        type="checkbox"
                                        className="form-checkbox"
                                        checked={formData.read_only}
                                        onChange={(e) => setFormData({ ...formData, read_only: e.target.checked })}
                                    />
                                    <span className="form-label" style={{ margin: 0 }}>Read-only</span>
                                </label>
                                <p className="text-sm" style={{ color: 'var(--text-tertiary)', marginTop: '0.35rem' }}>
                                    Nobody, admins included, can retry, remove, pause, clean or otherwise change jobs in this Redis
                                    from the dashboard. Use it for production you only want to watch.
                                </p>
                            </div>

                            <div className="form-group">
                                <label className="form-label" htmlFor="conn-key-prefix">Key prefix</label>
                                <input
                                    id="conn-key-prefix"
                                    type="text"
                                    className="form-input"
                                    value={formData.key_prefix}
                                    onChange={(e) => setFormData({ ...formData, key_prefix: e.target.value.trim() })}
                                    placeholder="bull"
                                    autoComplete="off"
                                    spellCheck={false}
                                />
                                <p className="text-sm" style={{ color: 'var(--text-tertiary)', marginTop: '0.35rem' }}>
                                    The <code>prefix</code> option your app passes to BullMQ. Leave blank for the
                                    default (<code>bull</code>). Test the connection to see which prefixes hold queues.
                                </p>
                                {detected && (() => {
                                    const summary = describeDetected(detected, formData.key_prefix);
                                    const found = (detected.prefixes || []).filter((p) => p.bullmq);
                                    return (
                                        <div
                                            role="status"
                                            style={{
                                                marginTop: '0.5rem', padding: '0.5rem 0.75rem', borderRadius: '6px',
                                                border: `1px solid ${summary.ok ? 'var(--border-color)' : 'var(--tone-warn)'}`,
                                                background: 'var(--bg-tertiary)', fontSize: '0.85rem',
                                            }}
                                        >
                                            <div>{summary.text}</div>
                                            {found.length > 0 && (
                                                <div className="flex gap-2" style={{ flexWrap: 'wrap', marginTop: '0.4rem' }}>
                                                    {found.map((p) => {
                                                        const value = p.prefix === 'bull' ? '' : p.prefix;
                                                        const active = (formData.key_prefix || '') === value;
                                                        return (
                                                            <button
                                                                key={p.prefix}
                                                                type="button"
                                                                className={`btn btn-small ${active ? 'btn-primary' : 'btn-secondary'}`}
                                                                onClick={() => setFormData({ ...formData, key_prefix: value })}
                                                                title={`e.g. ${p.sampleQueues.join(', ')} · ${p.version}`}
                                                                aria-pressed={active}
                                                            >
                                                                Use "{p.prefix}" · {p.queues} queue{p.queues === 1 ? '' : 's'}
                                                            </button>
                                                        );
                                                    })}
                                                </div>
                                            )}
                                        </div>
                                    );
                                })()}
                            </div>

                            <div className="form-group">
                                <label className="flex items-center gap-2" style={{ cursor: 'pointer' }}>
                                    <input
                                        type="checkbox"
                                        className="form-checkbox"
                                        checked={formData.tls}
                                        onChange={(e) => setFormData({ ...formData, tls: e.target.checked })}
                                    />
                                    <span className="form-label" style={{ margin: 0 }}>Use TLS/SSL</span>
                                </label>
                            </div>

                            {formData.tls && (
                                <div style={{ paddingLeft: '1.5rem', borderLeft: '2px solid var(--border-color)' }}>
                                    <div className="form-group">
                                        <label className="form-label" htmlFor="conn-tls-ca">CA Certificate (optional)</label>
                                        <textarea
                                            id="conn-tls-ca"
                                            className="form-input"
                                            rows={3}
                                            value={formData.tls_ca}
                                            onChange={(e) => setFormData({ ...formData, tls_ca: e.target.value })}
                                            placeholder={secretPlaceholder('tls_ca', '-----BEGIN CERTIFICATE-----')}
                                        />
                                    </div>
                                    <div className="grid grid-2">
                                        <div className="form-group">
                                            <label className="form-label" htmlFor="conn-tls-cert">Client Certificate (optional)</label>
                                            <textarea
                                                id="conn-tls-cert"
                                                className="form-input"
                                                rows={3}
                                                value={formData.tls_cert}
                                                onChange={(e) => setFormData({ ...formData, tls_cert: e.target.value })}
                                                placeholder={secretPlaceholder('tls_cert', '-----BEGIN CERTIFICATE-----')}
                                            />
                                        </div>
                                        <div className="form-group">
                                            <label className="form-label" htmlFor="conn-tls-key">Client Key (optional)</label>
                                            <textarea
                                                id="conn-tls-key"
                                                className="form-input"
                                                rows={3}
                                                value={formData.tls_key}
                                                onChange={(e) => setFormData({ ...formData, tls_key: e.target.value })}
                                                placeholder={secretPlaceholder('tls_key', '-----BEGIN PRIVATE KEY-----')}
                                            />
                                        </div>
                                    </div>
                                </div>
                            )}

                            <div className="form-group">
                                <label className="flex items-center gap-2" style={{ cursor: 'pointer' }}>
                                    <input
                                        type="checkbox"
                                        className="form-checkbox"
                                        checked={formData.ssh_enabled}
                                        onChange={(e) => setFormData({ ...formData, ssh_enabled: e.target.checked })}
                                    />
                                    <span className="form-label" style={{ margin: 0, display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                                        <Terminal size={15} /> Connect through an SSH tunnel
                                    </span>
                                </label>
                                {formData.ssh_enabled && (
                                    <p className="text-sm" style={{ color: 'var(--text-tertiary)', margin: '0.35rem 0 0 1.75rem' }}>
                                        Host and port above are resolved on the SSH server, so use the
                                        address Redis listens on there (often localhost:6379).
                                    </p>
                                )}
                            </div>

                            {formData.ssh_enabled && (
                                <div style={{ paddingLeft: '1.5rem', borderLeft: '2px solid var(--border-color)' }}>
                                    <div className="grid grid-2">
                                        <div className="form-group">
                                            <label className="form-label" htmlFor="ssh-host">SSH Host</label>
                                            <input
                                                id="ssh-host"
                                                type="text"
                                                className="form-input"
                                                value={formData.ssh_host}
                                                onChange={(e) => setFormData({ ...formData, ssh_host: e.target.value })}
                                                placeholder="bastion.example.com"
                                                required
                                            />
                                        </div>
                                        <div className="form-group">
                                            <label className="form-label" htmlFor="ssh-port">SSH Port</label>
                                            <input
                                                id="ssh-port"
                                                type="number"
                                                className="form-input"
                                                value={formData.ssh_port}
                                                onChange={(e) => setFormData({ ...formData, ssh_port: parseInt(e.target.value) || 22 })}
                                            />
                                        </div>
                                    </div>

                                    <div className="grid grid-2">
                                        <div className="form-group">
                                            <label className="form-label" htmlFor="ssh-username">SSH Username</label>
                                            <input
                                                id="ssh-username"
                                                type="text"
                                                className="form-input"
                                                value={formData.ssh_username}
                                                onChange={(e) => setFormData({ ...formData, ssh_username: e.target.value })}
                                                placeholder="ubuntu"
                                                required
                                            />
                                        </div>
                                        <div className="form-group">
                                            <label className="form-label" htmlFor="ssh-auth-method">Authentication</label>
                                            <select
                                                id="ssh-auth-method"
                                                className="form-input"
                                                value={formData.ssh_auth_method}
                                                onChange={(e) => setFormData({ ...formData, ssh_auth_method: e.target.value })}
                                            >
                                                <option value="password">Password</option>
                                                <option value="key">Private key</option>
                                                <option value="agent">SSH agent</option>
                                            </select>
                                        </div>
                                    </div>

                                    {formData.ssh_auth_method === 'password' && (
                                        <div className="form-group">
                                            <label className="form-label" htmlFor="ssh-password">SSH Password</label>
                                            <input
                                                id="ssh-password"
                                                type="password"
                                                autoComplete="off"
                                                className="form-input"
                                                value={formData.ssh_password}
                                                onChange={(e) => setFormData({ ...formData, ssh_password: e.target.value })}
                                                placeholder={secretPlaceholder('ssh_password', 'SSH account password')}
                                            />
                                        </div>
                                    )}

                                    {formData.ssh_auth_method === 'key' && (
                                        <>
                                            <div className="form-group">
                                                <div className="flex justify-between items-center" style={{ marginBottom: '0.35rem' }}>
                                                    <label className="form-label" style={{ margin: 0 }} htmlFor="ssh-private-key">
                                                        Private Key
                                                    </label>
                                                    <button
                                                        type="button"
                                                        className="btn btn-secondary btn-small"
                                                        onClick={() => keyFileRef.current?.click()}
                                                        style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}
                                                    >
                                                        <Upload size={14} /> Load key file
                                                    </button>
                                                </div>
                                                <input
                                                    ref={keyFileRef}
                                                    type="file"
                                                    accept=".pem,.key,.ppk,application/x-pem-file,text/plain,*"
                                                    style={{ display: 'none' }}
                                                    onChange={handleKeyFile}
                                                />
                                                <textarea
                                                    id="ssh-private-key"
                                                    className="form-input"
                                                    rows={5}
                                                    autoComplete="off"
                                                    spellCheck={false}
                                                    value={formData.ssh_private_key}
                                                    onChange={(e) => setFormData({ ...formData, ssh_private_key: e.target.value })}
                                                    placeholder={secretPlaceholder(
                                                        'ssh_private_key',
                                                        '-----BEGIN OPENSSH PRIVATE KEY-----'
                                                    )}
                                                    style={{ fontFamily: 'monospace', fontSize: '0.85rem' }}
                                                />
                                                <p className="text-sm" style={{ color: 'var(--text-tertiary)', marginTop: '0.35rem' }}>
                                                    The key is stored encrypted in this app's database. It never
                                                    leaves the server once saved.
                                                </p>
                                            </div>

                                            <div className="form-group">
                                                <label className="form-label" htmlFor="ssh-passphrase">Key Passphrase (optional)</label>
                                                <input
                                                    id="ssh-passphrase"
                                                    type="password"
                                                    autoComplete="off"
                                                    className="form-input"
                                                    value={formData.ssh_passphrase}
                                                    onChange={(e) => setFormData({ ...formData, ssh_passphrase: e.target.value })}
                                                    placeholder={secretPlaceholder('ssh_passphrase', 'Only if the key is encrypted')}
                                                />
                                            </div>
                                        </>
                                    )}

                                    {formData.ssh_auth_method === 'agent' && (
                                        <div className="form-group">
                                            <label className="form-label" htmlFor="ssh-agent-sock">Agent Socket (optional)</label>
                                            <input
                                                id="ssh-agent-sock"
                                                type="text"
                                                className="form-input"
                                                value={formData.ssh_agent_sock}
                                                onChange={(e) => setFormData({ ...formData, ssh_agent_sock: e.target.value })}
                                                placeholder="Defaults to SSH_AUTH_SOCK on the server"
                                            />
                                        </div>
                                    )}

                                    <div className="form-group">
                                        <label className="form-label" htmlFor="ssh-fingerprint">Host Key Fingerprint (optional)</label>
                                        <input
                                            id="ssh-fingerprint"
                                            type="text"
                                            className="form-input"
                                            value={formData.ssh_host_fingerprint}
                                            onChange={(e) => setFormData({ ...formData, ssh_host_fingerprint: e.target.value })}
                                            placeholder="SHA256:xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
                                            style={{ fontFamily: 'monospace', fontSize: '0.85rem' }}
                                        />
                                        <p className="text-sm" style={{ color: 'var(--text-tertiary)', marginTop: '0.35rem' }}>
                                            Recommended. Get it with{' '}
                                            <code>ssh-keyscan -t rsa,ed25519 HOST | ssh-keygen -lf -</code>.
                                            Left empty, the server's identity is not verified.
                                        </p>
                                    </div>
                                </div>
                            )}

                            <div className="flex gap-2 justify-end">
                                <button
                                    type="button"
                                    className="btn btn-secondary"
                                    onClick={() => { setShowModal(false); resetForm(); }}
                                >
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    className="btn btn-secondary"
                                    onClick={handleTestForm}
                                    disabled={testingForm || !formData.host || !formData.port}
                                >
                                    {testingForm ? 'Testing...' : 'Test'}
                                </button>
                                <button type="submit" className="btn btn-primary">
                                    {editingId ? 'Update' : 'Create'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}
