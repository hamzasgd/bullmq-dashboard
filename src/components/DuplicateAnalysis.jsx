import { useEffect, useState } from 'react';
import { AlertTriangle, Search, GitMerge, Microscope, SlidersHorizontal } from 'lucide-react';
import { api } from '../utils/api';
import { usePermissions } from '../utils/permissions';
import { useToast } from './Toast';

// Human wording for a profile field path. @name / @data are special tokens
// (server/services/queue/profiles.js).
const describePath = (path) => {
    if (path === '@data') return 'identical payload';
    if (path === '@name') return 'job name';
    return `"${path}"`;
};

const smallSelect = {
    padding: '0.4rem 0.6rem', borderRadius: '6px',
    border: '1px solid var(--border-color)', background: 'var(--bg-tertiary)',
    color: 'var(--text-primary)', fontSize: '0.8125rem',
};

// Inline field-level diff for one entity's jobs. Fetches only those jobs (ids
// come from the duplicate group), so it doesn't re-scan the queue.
function EntityDiff({ connectionId, queueName, group }) {
    const [diff, setDiff] = useState(null);
    const [loading, setLoading] = useState(false);
    const toast = useToast();

    const inspect = async () => {
        setLoading(true);
        try {
            const result = await api.getPayloadDiff(connectionId, queueName, group.jobIds);
            if (!result || result.error) throw new Error(result?.error || 'Unexpected response');
            setDiff(result);
        } catch (err) {
            toast.error(`Inspect failed: ${err.message || 'Unknown error'}`);
        } finally {
            setLoading(false);
        }
    };

    if (!diff) {
        return (
            <div style={{ marginTop: '0.4rem' }}>
                <button onClick={inspect} className="btn btn-secondary btn-small" disabled={loading}
                    style={{ padding: '0.2rem 0.5rem', fontSize: '0.8125rem' }}>
                    <Microscope size={12} /> {loading ? 'Inspecting...' : 'What changed?'}
                </button>
            </div>
        );
    }

    if (diff.matched === 0) {
        return (
            <div className="text-xs" style={{ marginTop: '0.4rem', color: 'var(--text-tertiary)' }}>
                Could not read these jobs (they may have completed).
            </div>
        );
    }

    // With no significant fields in the profile, every change counts.
    const hasSignificant = (diff.significantFields || []).length > 0;
    const headlineCount = hasSignificant ? diff.significantTransitions : diff.changedTransitions;
    const headline = headlineCount === 0
        ? (hasSignificant
            ? 'No significant field changed: safe to collapse to the latest.'
            : 'Payloads are identical: safe to collapse to the latest.')
        : (hasSignificant
            ? `${headlineCount} of ${diff.transitions} comparison(s) changed a significant field.`
            : `${headlineCount} of ${diff.transitions} comparison(s) changed the payload.`);

    return (
        <div style={{ marginTop: '0.4rem' }}>
            <div className="text-xs" style={{ background: 'var(--bg-secondary)', borderRadius: '6px', padding: '0.5rem' }}>
                <div style={{ marginBottom: '0.35rem' }}>
                    Inspected {diff.matched} job(s), {diff.transitions} comparison(s)
                    {diff.partial && ' (partial: slow connection)'}.{' '}
                    <strong style={{ color: headlineCount === 0 ? 'var(--tone-good)' : 'var(--tone-bad)' }}>{headline}</strong>
                    {diff.churnTransitions > 0 && (
                        <span style={{ color: 'var(--text-tertiary)' }}>
                            {' '}({diff.churnTransitions} touched a significant field only in noise keys:{' '}
                            {(diff.profile?.noiseKeys || []).join(', ')}.)
                        </span>
                    )}
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.3rem' }}>
                    {diff.fieldChangeFrequency.slice(0, 12).map(f => (
                        <span key={f.field}
                            className={`badge ${f.significant ? 'badge-warning' : 'badge-primary'}`}
                            title={f.significant ? 'significant field (see breakdown below)' : 'not marked significant'}>
                            {f.field}: {f.changes}/{diff.transitions}
                        </span>
                    ))}
                </div>

                {diff.nestedChangeFrequency?.length > 0 && (
                    <div style={{ marginTop: '0.5rem' }}>
                        <div style={{ color: 'var(--text-tertiary)', marginBottom: '0.25rem' }}>
                            Inside the significant fields:
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.3rem' }}>
                            {diff.nestedChangeFrequency.slice(0, 14).map(n => (
                                <span key={n.path}
                                    className={`badge ${n.noise ? 'badge-primary' : 'badge-error'}`}
                                    title={n.noise ? 'noise key: ignored' : 'real change'}>
                                    {n.noise ? '' : '! '}{n.path}: {n.changes}
                                </span>
                            ))}
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}

const FIELD_HELP = {
    dedupField: ['Duplicate key', 'Jobs sharing this value are duplicates. @data = identical payloads.'],
    entityField: ['Entity', 'Jobs about the same thing (e.g. userId, payload.id). Blank = skip this check.'],
    topicField: ['Topic', 'Groups jobs by kind. @name = the job name.'],
    payloadField: ['Payload', 'Part of the data to diff. Blank = all of it.'],
    orderByPath: ['Order by', 'Timestamp in the data that orders events. Blank = when the job was added.'],
};
const LIST_HELP = {
    significantFields: ['Significant fields', 'Top-level payload fields whose change matters. Blank = any change counts.'],
    noiseKeys: ['Noise keys', 'Nested keys whose changes are ignored inside significant fields.'],
};

// Lists are edited as comma-separated text.
const toDraft = (profile) => ({
    ...profile,
    significantFields: profile.significantFields.join(', '),
    noiseKeys: profile.noiseKeys.join(', '),
});
const fromDraft = (d) => ({
    ...d,
    significantFields: d.significantFields.split(',').map(s => s.trim()).filter(Boolean),
    noiseKeys: d.noiseKeys.split(',').map(s => s.trim()).filter(Boolean),
});

// Edit which fields the scan reads. Saved per queue on the server; "Reset"
// goes back to the preset picked by sampling the queue's jobs.
function ProfileEditor({ connectionId, queueName, onSaved, onClose }) {
    const { isAdmin } = usePermissions();
    const [state, setState] = useState(null); // response from GET /profile
    const [draft, setDraft] = useState(null);
    const [busy, setBusy] = useState(false);
    const [loadError, setLoadError] = useState(null);
    const toast = useToast();

    useEffect(() => {
        let cancelled = false;
        api.getQueueProfile(connectionId, queueName)
            .then((result) => {
                if (cancelled) return;
                setState(result);
                setDraft(toDraft(result.profile));
            })
            .catch((err) => { if (!cancelled) setLoadError(err.message); });
        return () => { cancelled = true; };
    }, [connectionId, queueName]);

    const pickPreset = (name) => {
        if (name === 'custom') {
            setDraft({ ...draft, preset: 'custom' });
        } else {
            // Picked job-list columns belong to the queue, not the preset.
            setDraft({ ...toDraft(state.presets[name]), columns: draft.columns || [] });
        }
    };

    // Editing any field makes it a custom profile.
    const setField = (key, value) => setDraft({ ...draft, [key]: value, preset: 'custom' });

    const save = async () => {
        setBusy(true);
        try {
            // Picked columns and history days are set elsewhere on the page;
            // save only the diagnostic fields so a stale copy cannot undo them.
            const { columns: _columns, historyDays: _historyDays, ...diagnostic } = fromDraft(draft);
            await api.patchQueueProfile(connectionId, queueName, diagnostic);
            toast.success('Profile saved');
            onSaved();
        } catch (err) {
            toast.error(err.message);
        } finally {
            setBusy(false);
        }
    };

    const reset = async () => {
        setBusy(true);
        try {
            await api.resetQueueProfile(connectionId, queueName);
            toast.success('Profile reset to auto-detect');
            onSaved();
        } catch (err) {
            toast.error(err.message);
        } finally {
            setBusy(false);
        }
    };

    const box = {
        border: '1px solid var(--border-color)', borderRadius: '8px', padding: '0.75rem',
        marginBottom: '0.75rem', background: 'var(--bg-secondary)',
    };

    if (loadError) {
        return <div className="text-xs" style={{ ...box, color: 'var(--tone-bad)' }}>Could not load profile: {loadError}</div>;
    }
    if (!draft) {
        return <div className="text-xs" style={{ ...box, color: 'var(--text-tertiary)' }}>Loading profile...</div>;
    }

    const input = (key) => (
        <input
            id={`profile-${key}`}
            className="form-input"
            value={draft[key]}
            onChange={(e) => setField(key, e.target.value)}
            spellCheck={false}
            autoComplete="off"
            style={{ fontSize: '0.8125rem', padding: '0.35rem 0.5rem' }}
        />
    );

    return (
        <div className="text-xs" style={box}>
            <div className="flex items-center gap-2 mb-2" style={{ flexWrap: 'wrap' }}>
                <label htmlFor="profile-preset"><strong>Preset</strong></label>
                <select id="profile-preset" value={draft.preset} onChange={(e) => pickPreset(e.target.value)} style={smallSelect}>
                    {Object.entries(state.presetLabels).map(([name, label]) => (
                        <option key={name} value={name}>{label}</option>
                    ))}
                    <option value="custom">Custom</option>
                </select>
                <span style={{ color: 'var(--text-tertiary)' }}>
                    {state.source === 'saved'
                        ? 'Saved for this queue.'
                        : `Not saved: auto-detected from ${state.detected?.sampled ?? 0} job(s).`}
                </span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.5rem' }}>
                {Object.entries(FIELD_HELP).map(([key, [label, help]]) => (
                    <div key={key}>
                        <label htmlFor={`profile-${key}`} style={{ display: 'block', marginBottom: '0.2rem' }}>{label}</label>
                        {input(key)}
                        <div style={{ color: 'var(--text-tertiary)', marginTop: '0.15rem' }}>{help}</div>
                    </div>
                ))}
                {Object.entries(LIST_HELP).map(([key, [label, help]]) => (
                    <div key={key}>
                        <label htmlFor={`profile-${key}`} style={{ display: 'block', marginBottom: '0.2rem' }}>{label}</label>
                        {input(key)}
                        <div style={{ color: 'var(--text-tertiary)', marginTop: '0.15rem' }}>{help} Comma-separated.</div>
                    </div>
                ))}
            </div>

            <div className="flex gap-2 mt-2" style={{ justifyContent: 'flex-end' }}>
                {!isAdmin && <span className="text-xs" style={{ color: 'var(--text-tertiary)', marginRight: 'auto' }}>Only admins can change the profile.</span>}
                {isAdmin && state.source === 'saved' && (
                    <button type="button" className="btn btn-secondary btn-small" onClick={reset} disabled={busy}>
                        Reset to auto-detect
                    </button>
                )}
                <button type="button" className="btn btn-secondary btn-small" onClick={onClose} disabled={busy}>{isAdmin ? 'Cancel' : 'Close'}</button>
                {isAdmin && <button type="button" className="btn btn-primary btn-small" onClick={save} disabled={busy}>
                    {busy ? 'Saving...' : 'Save profile'}
                </button>}
            </div>
        </div>
    );
}

const SAMPLE_OPTIONS = [500, 1000, 2000, 5000];

const num = (v) => (v ?? 0).toLocaleString();

// On-demand diagnostic: samples a queue's live/failed jobs and reports two
// distinct problems, using the fields named by the queue's profile: the same
// duplicate key in more than one job, and one entity with several jobs queued
// at once. Read-only.
export default function DuplicateAnalysis({ connectionId, queueName }) {
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(false);
    const [sampleSize, setSampleSize] = useState(1000);
    const [editing, setEditing] = useState(false);
    const toast = useToast();

    const scan = async () => {
        setLoading(true);
        try {
            const result = await api.getDuplicateAnalysis(connectionId, queueName, sampleSize);
            if (!result || result.error) throw new Error(result?.error || 'Unexpected response');
            setData(result);
        } catch (err) {
            toast.error(`Duplicate scan failed: ${err.message || 'Unknown error'}`);
        } finally {
            setLoading(false);
        }
    };

    const topicEntries = data ? Object.entries(data.topics).sort((a, b) => b[1] - a[1]) : [];
    const profile = data?.profile;
    const dedupLabel = profile?.dedupField === '@data'
        ? 'Identical payloads in multiple jobs'
        : `Same ${describePath(profile?.dedupField || '')} in multiple jobs`;

    return (
        <div style={{ marginTop: '1rem', borderTop: '1px dashed var(--border-color)', paddingTop: '1rem' }}>
            <div className="flex justify-between items-center mb-2" style={{ flexWrap: 'wrap', gap: '0.5rem' }}>
                <strong style={{ fontSize: '0.8125rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                    <GitMerge size={14} /> Duplicate &amp; ordering check
                </strong>
                <div className="flex gap-2 items-center">
                    <button
                        onClick={() => setEditing(!editing)}
                        className="btn btn-secondary btn-small"
                        aria-expanded={editing}
                        title="Which job fields this check reads"
                    >
                        <SlidersHorizontal size={13} /> Profile
                    </button>
                    <select
                        value={sampleSize}
                        onChange={(e) => setSampleSize(parseInt(e.target.value))}
                        aria-label="Sample size"
                        style={{ ...smallSelect, cursor: 'pointer' }}
                    >
                        {SAMPLE_OPTIONS.map(n => <option key={n} value={n}>sample {n}</option>)}
                    </select>
                    <button onClick={scan} className="btn btn-secondary btn-small" disabled={loading}>
                        <Search size={13} /> {loading ? 'Scanning...' : 'Scan'}
                    </button>
                </div>
            </div>

            {editing && (
                <ProfileEditor
                    connectionId={connectionId}
                    queueName={queueName}
                    onClose={() => setEditing(false)}
                    onSaved={() => { setEditing(false); scan(); }}
                />
            )}

            {!data ? (
                <p className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                    Samples pending and failed jobs to find the same work enqueued twice, or one entity
                    with several jobs queued together. Completed jobs are usually removed, so this reflects
                    what is queued now. Use Profile to choose which job fields to compare.
                </p>
            ) : data.sampled === 0 ? (
                <p className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                    No pending or failed jobs to inspect right now.
                </p>
            ) : (
                <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                    <div className="mb-2" style={{ color: 'var(--text-tertiary)' }}>
                        Sampled {num(data.sampled)}
                        {data.requested > data.sampled && ` of ${num(data.requested)}`} job(s) across{' '}
                        {data.states.join(' / ')}, using the{' '}
                        <strong>{profile?.preset === 'custom' ? 'custom' : profile?.preset}</strong> profile
                        {data.profileSource === 'detected' ? ' (auto-detected)' : ''}.
                        {data.missingDedupField > 0 &&
                            ` ${num(data.missingDedupField)} had no ${describePath(data.fields.dedupField)}.`}
                        {data.partial && (
                            <span style={{ color: 'var(--tone-warn)' }}>
                                {' '}Scan stopped early (slow connection): counts cover the jobs read, not the whole queue.
                            </span>
                        )}
                    </div>

                    {topicEntries.length > 1 && (
                        <div className="mb-3" style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                            {topicEntries.map(([topic, count]) => (
                                <span key={topic} className="badge badge-primary">
                                    {topic}: {num(count)}
                                </span>
                            ))}
                        </div>
                    )}

                    {/* Duplicates */}
                    <div
                        style={{
                            border: `1px solid ${data.duplicateDeliveries.count > 0 ? 'var(--tone-bad)' : 'var(--border-color)'}`,
                            borderRadius: '8px', padding: '0.6rem', marginBottom: '0.6rem',
                        }}
                    >
                        <div className="flex items-center gap-2 mb-1">
                            {data.duplicateDeliveries.count > 0 && <AlertTriangle size={14} style={{ color: 'var(--tone-bad)' }} />}
                            <strong>{dedupLabel}: {num(data.duplicateDeliveries.count)}</strong>
                            {data.duplicateDeliveries.count > 0 && (
                                <span style={{ color: 'var(--text-tertiary)' }}>
                                    ({num(data.duplicateDeliveries.affectedJobs)} jobs)
                                </span>
                            )}
                        </div>
                        {data.duplicateDeliveries.count === 0 ? (
                            <span style={{ color: 'var(--tone-good)' }}>None found in this sample.</span>
                        ) : (
                            <ul style={{ margin: '0.25rem 0 0', paddingLeft: '1.1rem' }}>
                                {data.duplicateDeliveries.groups.slice(0, 15).map(g => (
                                    <li key={g.key} style={{ wordBreak: 'break-all' }}>
                                        <code title={profile?.dedupField === '@data' ? 'SHA-1 of the payload' : undefined}>
                                            {profile?.dedupField === '@data' ? g.key.slice(0, 12) : g.key}
                                        </code>{' '}
                                        {g.count}× · {g.topics.join(', ')}
                                        {' · '}{Object.entries(g.states).map(([s, n]) => `${s}:${n}`).join(' ')}
                                        {' · '}jobs {g.jobIds.slice(0, 5).join(', ')}{g.jobIds.length > 5 ? '…' : ''}
                                    </li>
                                ))}
                                {data.duplicateDeliveries.count > 15 && (
                                    <li style={{ color: 'var(--text-tertiary)' }}>
                                        +{num(data.duplicateDeliveries.count - 15)} more
                                    </li>
                                )}
                            </ul>
                        )}
                    </div>

                    {/* Several jobs for one entity */}
                    <div
                        style={{
                            border: `1px solid ${data.multiEventEntities.count > 0 ? 'var(--tone-warn)' : 'var(--border-color)'}`,
                            borderRadius: '8px', padding: '0.6rem',
                        }}
                    >
                        {!profile?.entityField ? (
                            <span style={{ color: 'var(--text-tertiary)' }}>
                                Set an <strong>Entity</strong> field in the profile (for example <code>userId</code>) to
                                find several jobs queued for the same thing and diff what changed between them.
                            </span>
                        ) : (
                            <>
                                <div className="flex items-center gap-2 mb-1">
                                    {data.multiEventEntities.count > 0 && <AlertTriangle size={14} style={{ color: 'var(--tone-warn)' }} />}
                                    <strong>
                                        Several jobs queued for one {describePath(profile.entityField)}: {num(data.multiEventEntities.count)}
                                    </strong>
                                </div>
                                {data.multiEventEntities.count === 0 ? (
                                    <span style={{ color: 'var(--tone-good)' }}>None found in this sample.</span>
                                ) : (
                                    <ul style={{ margin: '0.25rem 0 0', paddingLeft: '1.1rem' }}>
                                        {data.multiEventEntities.groups.slice(0, 15).map(g => (
                                            <li key={g.key} style={{ wordBreak: 'break-all', marginBottom: '0.4rem' }}>
                                                <code>{g.key}</code>: {g.count} jobs (
                                                {Object.entries(g.topics).map(([t, n]) => `${t}×${n}`).join(', ')})
                                                <EntityDiff connectionId={connectionId} queueName={queueName} group={g} />
                                            </li>
                                        ))}
                                        {data.multiEventEntities.count > 15 && (
                                            <li style={{ color: 'var(--text-tertiary)' }}>
                                                +{num(data.multiEventEntities.count - 15)} more
                                            </li>
                                        )}
                                    </ul>
                                )}
                            </>
                        )}
                    </div>

                    <p className="text-xs mt-2" style={{ color: 'var(--text-tertiary)', display: 'flex', gap: '0.4rem' }}>
                        <AlertTriangle size={12} style={{ flexShrink: 0, marginTop: 2 }} />
                        Duplicates point to at-least-once retries, a stalled job re-run, or the producer enqueueing
                        the same work twice. Several jobs for one entity queued together are the ones that may need
                        to be serialized or collapsed to the latest.
                    </p>
                </div>
            )}
        </div>
    );
}
