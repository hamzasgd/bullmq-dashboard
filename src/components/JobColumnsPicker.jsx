import { useState } from 'react';
import { Columns3 } from 'lucide-react';
import { parseColumns, suggestColumns, MAX_COLUMNS } from '../utils/jobColumns';

// Lets a person choose which fields of the job data show as columns in the
// job list. Saved per queue, for everyone. Nothing is shown until picked.
export default function JobColumnsPicker({ columns, jobs, canEdit, onSave }) {
    const [open, setOpen] = useState(false);
    const [text, setText] = useState('');
    const [error, setError] = useState(null);
    const [busy, setBusy] = useState(false);

    const start = () => {
        setText(columns.join(', '));
        setError(null);
        setOpen(true);
    };

    const draft = parseColumns(text);
    const picked = draft.columns || [];
    const suggestions = open ? suggestColumns(jobs, picked) : [];

    const add = (path) => {
        setText(picked.length ? `${picked.join(', ')}, ${path}` : path);
        setError(null);
    };

    const save = async () => {
        if (draft.error) { setError(draft.error); return; }
        setBusy(true);
        try {
            await onSave(draft.columns);
            setOpen(false);
        } catch (err) {
            setError(err.message || 'Could not save the columns');
        } finally {
            setBusy(false);
        }
    };

    if (!open) {
        return (
            <div className="flex items-center gap-2 mb-2 text-sm" style={{ flexWrap: 'wrap', color: 'var(--text-tertiary)' }}>
                <Columns3 size={15} aria-hidden="true" />
                {columns.length === 0
                    ? <span>No columns from the job data yet.</span>
                    : <span>Columns from the job data: {columns.map((c) => <code key={c} style={{ marginRight: '0.3rem' }}>{c}</code>)}</span>}
                {canEdit && (
                    <button type="button" className="btn btn-secondary btn-small" onClick={start}>
                        {columns.length === 0 ? 'Add columns' : 'Change'}
                    </button>
                )}
            </div>
        );
    }

    return (
        <div className="mb-3" style={{ padding: '0.85rem', border: '1px solid var(--border-color)', borderRadius: 'var(--radius-md)' }}>
            <label htmlFor="job-columns" className="text-sm" style={{ display: 'block', marginBottom: '0.35rem' }}>
                <strong>Fields to show as columns</strong> (up to {MAX_COLUMNS}, separated by commas)
            </label>
            <input
                id="job-columns"
                className="form-input"
                value={text}
                onChange={(e) => { setText(e.target.value); setError(null); }}
                placeholder="tenant, customer.id"
                autoFocus
            />
            <p className="text-sm mt-1" style={{ color: 'var(--text-tertiary)' }}>
                Use the field name as it is in the job data. For a field inside another, join the names with a dot.
                Saved for this queue and shown to everyone.
            </p>
            {suggestions.length > 0 && (
                <div className="flex items-center gap-2 mt-2 text-sm" style={{ flexWrap: 'wrap' }}>
                    <span style={{ color: 'var(--text-tertiary)' }}>Found in the jobs on this page:</span>
                    {suggestions.map((path) => (
                        <button key={path} type="button" className="btn btn-secondary btn-small"
                            disabled={picked.length >= MAX_COLUMNS} onClick={() => add(path)}>
                            + {path}
                        </button>
                    ))}
                </div>
            )}
            {(error || draft.error) && <div className="alert alert-error mt-2">{error || draft.error}</div>}
            <div className="flex gap-2 mt-2">
                <button type="button" className="btn btn-primary btn-small" onClick={save} disabled={busy || Boolean(draft.error)}>
                    {busy ? 'Saving...' : 'Save columns'}
                </button>
                <button type="button" className="btn btn-secondary btn-small" onClick={() => setOpen(false)} disabled={busy}>Cancel</button>
            </div>
        </div>
    );
}
