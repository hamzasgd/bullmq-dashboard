import { useState } from 'react';
import { BookOpen, Pencil, Trash2, ExternalLink } from 'lucide-react';
import { api } from '../utils/api';
import { useConfirm } from './ConfirmDialog';
import { useToast } from './Toast';
import { formatRelativeTime } from '../utils/dateUtils';
import { NOTE_ACTION_OPTIONS, noteBadgeClass, noteScope, noteForm } from '../utils/knownCause';

// What the team knows about one failure cause: shown when the cause is opened,
// with a form to write it down so the next person does not start from zero.
export default function KnownCauseNote({ connectionId, queueName, group, canEdit, onSaved }) {
    const note = group.known;
    const [editing, setEditing] = useState(false);
    const [form, setForm] = useState(() => noteForm(group, queueName));
    const [busy, setBusy] = useState(false);
    const { confirm } = useConfirm();
    const toast = useToast();

    const open = () => { setForm(noteForm(group, queueName)); setEditing(true); };

    const save = async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
            // Moving a note to another scope: remove the old one, or both would exist.
            if (note && note.queuePattern !== form.queuePattern) await api.deleteKnownCause(connectionId, note.id);
            await api.saveKnownCause(connectionId, { ...form, action: form.action || null, link: form.link || null });
            toast.success('Note saved');
            setEditing(false);
            onSaved?.();
        } catch (err) {
            toast.error(err.message);
        } finally {
            setBusy(false);
        }
    };

    const remove = async () => {
        const ok = await confirm({ title: 'Delete note', message: `Delete the note "${note.title}"? The failed jobs are not touched.`, confirmText: 'Delete note', type: 'danger' });
        if (!ok) return;
        try {
            await api.deleteKnownCause(connectionId, note.id);
            toast.success('Note deleted');
            onSaved?.();
        } catch (err) {
            toast.error(err.message);
        }
    };

    if (editing) {
        return (
            <form onSubmit={save} style={{ marginBottom: '0.6rem', display: 'flex', flexDirection: 'column', gap: '0.5rem', maxWidth: '760px' }}>
                <input className="form-input" required minLength={3} maxLength={120} placeholder="What this failure means, in one line" aria-label="What this failure means"
                    value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
                <textarea className="form-input" rows={3} maxLength={2000} placeholder="Details: why it happens, how it was fixed, what to check (optional)" aria-label="Details"
                    value={form.explanation} onChange={(e) => setForm({ ...form, explanation: e.target.value })} />
                <div className="flex gap-2" style={{ flexWrap: 'wrap' }}>
                    <select className="form-select" style={{ width: 'auto' }} aria-label="What to do" value={form.action} onChange={(e) => setForm({ ...form, action: e.target.value })}>
                        {NOTE_ACTION_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                    <input className="form-input" style={{ flex: 1, minWidth: '220px' }} type="url" maxLength={500} placeholder="Link to the fix, ticket or runbook (optional)" aria-label="Link"
                        value={form.link} onChange={(e) => setForm({ ...form, link: e.target.value })} />
                </div>
                <label className="text-xs" style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                    Applies to: a queue name, * for every queue in this connection, or a pattern like emails-shard-*
                    <input className="form-input" required maxLength={300} value={form.queuePattern} onChange={(e) => setForm({ ...form, queuePattern: e.target.value })} />
                </label>
                <div className="flex gap-2">
                    <button type="submit" className="btn btn-primary btn-small" disabled={busy}>Save note</button>
                    <button type="button" className="btn btn-secondary btn-small" onClick={() => setEditing(false)}>Cancel</button>
                </div>
            </form>
        );
    }

    if (!note) {
        return canEdit ? (
            <div style={{ marginBottom: '0.5rem' }}>
                <button type="button" className="btn btn-secondary btn-small" onClick={open}><BookOpen size={14} /> Write down what this means</button>
            </div>
        ) : null;
    }

    return (
        <div style={{ marginBottom: '0.6rem', padding: '0.6rem 0.75rem', borderLeft: '2px solid var(--tone-info)', background: 'var(--tint-info)' }}>
            <div className="flex items-center gap-2" style={{ flexWrap: 'wrap', color: 'var(--text-primary)' }}>
                <BookOpen size={14} />
                <strong>{note.title}</strong>
                {note.actionLabel && <span className={noteBadgeClass(note.action)}>{note.actionLabel}</span>}
            </div>
            {note.explanation && <div style={{ marginTop: '0.35rem', color: 'var(--text-secondary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{note.explanation}</div>}
            <div style={{ marginTop: '0.35rem' }}>
                {note.link && <><a href={note.link} target="_blank" rel="noopener noreferrer">Open the link <ExternalLink size={11} style={{ verticalAlign: '-1px' }} /></a>{' · '}</>}
                Saved by {note.updatedBy || note.createdBy || 'someone'} {formatRelativeTime(note.updatedAt)} · applies to {noteScope(note.queuePattern, queueName)}
            </div>
            {canEdit && (
                <div className="flex gap-2" style={{ marginTop: '0.4rem' }}>
                    <button type="button" className="btn btn-secondary btn-small" onClick={open}><Pencil size={13} /> Edit</button>
                    <button type="button" className="btn btn-secondary btn-small" onClick={remove}><Trash2 size={13} /> Delete note</button>
                </div>
            )}
        </div>
    );
}
