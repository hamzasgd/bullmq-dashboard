import { useState, useEffect, useCallback } from 'react';
import { RotateCw, Trash2, RefreshCw, ChevronDown, ChevronRight, AlertTriangle, BookOpen } from 'lucide-react';
import { api } from '../utils/api';
import { useConfirm } from './ConfirmDialog';
import { useToast } from './Toast';
import { usePermissions } from '../utils/permissions';
import { formatTimestamp, formatRelativeTime } from '../utils/dateUtils';
import { retryBadge, retryConfirm, unlikelyShare } from '../utils/retryAdvice';
import KnownCauseNote from './KnownCauseNote';
import { notesNotSeen } from '../utils/knownCause';

const SAMPLE_OPTIONS = [200, 500, 1000, 2000];

// Groups failed jobs by root cause so a single bug affecting hundreds of jobs
// can be retried or cleared in one action instead of one row at a time.
export default function FailureTriage({ connectionId, queueName, onChange }) {
    const { canOperate, role } = usePermissions();
    const writable = canOperate(connectionId);
    // Notes live in the dashboard, not in Redis, so a read-only connection can have them.
    const canNote = role === 'operator' || role === 'admin';
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(false);
    const [busyKey, setBusyKey] = useState(null);
    const [sampleSize, setSampleSize] = useState(500);
    const [expanded, setExpanded] = useState(null);
    const [notes, setNotes] = useState([]);
    const [showOther, setShowOther] = useState(false);
    const { confirm } = useConfirm();
    const toast = useToast();

    const load = useCallback(async (showLoader = true) => {
        if (!connectionId || !queueName) return;
        if (showLoader) setLoading(true);
        try {
            const result = await api.getFailureGroups(connectionId, queueName, sampleSize);
            if (!result || !Array.isArray(result.groups)) {
                throw new Error(result?.error || 'Unexpected response');
            }
            setData(result);
            // Notes for causes that are not failing right now. Never blocks the list.
            api.getKnownCauses(connectionId).then((list) => setNotes(Array.isArray(list) ? list : [])).catch(() => {});
        } catch (err) {
            toast.error(`Failed to group failures: ${err.message || 'Unknown error'}`);
        } finally {
            setLoading(false);
        }
    }, [connectionId, queueName, sampleSize]);

    useEffect(() => { load(true); }, [load]);

    const runBulk = async (key, action, ids) => {
        setBusyKey(key);
        try {
            const result = action === 'retry'
                ? await api.bulkRetryJobs(connectionId, queueName, { ids })
                : await api.bulkRemoveJobs(connectionId, queueName, ids);

            const verb = action === 'retry' ? 'Retried' : 'Removed';
            if (result.failed?.length) {
                toast.warning(`${verb} ${result.succeeded} of ${result.requested}; ${result.failed.length} failed`);
            } else {
                toast.success(`${verb} ${result.succeeded} job(s)`);
            }
            await load(false);
            onChange?.();
        } catch (err) {
            toast.error(err.message || `Bulk ${action} failed`);
        } finally {
            setBusyKey(null);
        }
    };

    const handleGroupRetry = async (group) => {
        const ok = await confirm(retryConfirm(group.retry, {
            title: 'Retry failure group',
            message: `Move ${group.ids.length} job(s) matching this error back to waiting?`
                + (group.count > group.ids.length
                    ? ` Only the ${group.ids.length} newest of ${group.count} matching jobs are included.`
                    : ''),
            confirmText: `Retry ${group.ids.length}`,
        }));
        if (ok) runBulk(group.key, 'retry', group.ids);
    };

    const handleGroupRemove = async (group) => {
        const ok = await confirm({
            title: 'Remove failure group',
            message: `Permanently delete ${group.ids.length} failed job(s) matching this error? This cannot be undone.`,
            confirmText: `Delete ${group.ids.length}`,
            type: 'danger',
        });
        if (ok) runBulk(group.key, 'remove', group.ids);
    };

    const handleRetryAll = async () => {
        const flagged = unlikelyShare(data.groups);
        const ok = await confirm({
            title: 'Retry all failed jobs',
            message: (flagged.causes > 0
                ? `For ${flagged.jobs.toLocaleString()} of the ${data.sampled.toLocaleString()} sampled jobs (${flagged.causes} cause${flagged.causes === 1 ? '' : 's'}) a retry is unlikely to help: they will most likely fail the same way. Retry the other causes one by one instead.\n\n`
                : '')
                + `Move all ${data.totalFailed.toLocaleString()} failed job(s) in "${queueName}" back to waiting?`
                + ' They will be reprocessed in addition to the existing backlog.',
            confirmText: 'Retry all',
            type: 'danger',
        });
        if (!ok) return;

        setBusyKey('__all__');
        try {
            const result = await api.bulkRetryJobs(connectionId, queueName, { all: true });
            toast.success(result.message || `Retried ${result.retried} job(s)`);
            await load(false);
            onChange?.();
        } catch (err) {
            toast.error(err.message || 'Retry all failed');
        } finally {
            setBusyKey(null);
        }
    };

    if (loading && !data) {
        return (
            <div className="card mb-4 flex justify-center" style={{ padding: '2rem' }}>
                <div className="spinner"></div>
            </div>
        );
    }

    const otherNotes = notesNotSeen(notes, data?.groups || [], queueName);
    const otherNotesBlock = otherNotes.length > 0 && (
        <div className="text-xs" style={{ marginTop: '0.75rem', color: 'var(--text-tertiary)' }}>
            <button type="button" className="btn btn-secondary btn-small" onClick={() => setShowOther(!showOther)}>
                <BookOpen size={13} /> {otherNotes.length} saved note{otherNotes.length === 1 ? '' : 's'} for failures not happening now
            </button>
            {showOther && (
                <div style={{ marginTop: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                    {otherNotes.map((n) => (
                        <div key={n.id}>
                            <code style={{ display: 'block', marginBottom: '0.25rem', wordBreak: 'break-word' }}>{n.causeKey}</code>
                            <KnownCauseNote connectionId={connectionId} queueName={queueName} group={{ key: n.causeKey, known: n }} canEdit={canNote} onSaved={() => load(false)} />
                        </div>
                    ))}
                </div>
            )}
        </div>
    );

    if (!data) return null;
    if (data.totalFailed === 0) {
        return otherNotesBlock ? (
            <div className="card mb-4">
                <h4 style={{ margin: 0 }}>Failure causes</h4>
                <p className="text-xs mt-1" style={{ color: 'var(--text-tertiary)' }}>Nothing is failed in this queue right now.</p>
                {otherNotesBlock}
            </div>
        ) : null;
    }

    return (
        <div className="card mb-4">
            <div className="flex justify-between items-center mb-3" style={{ flexWrap: 'wrap', gap: '0.5rem' }}>
                <div>
                    <h4 style={{ margin: 0 }}>Failure causes</h4>
                    <p className="text-xs mt-1" style={{ color: 'var(--text-tertiary)' }}>
                        {data.groups.length} distinct cause{data.groups.length === 1 ? '' : 's'} across{' '}
                        {data.sampled.toLocaleString()} sampled of {data.totalFailed.toLocaleString()} failed
                        {data.truncated && ' (newest first)'}
                    </p>
                </div>

                <div className="flex gap-2 items-center">
                    <select
                        value={sampleSize}
                        onChange={(e) => setSampleSize(parseInt(e.target.value))}
                        style={{
                            padding: '0.5rem 0.75rem',
                            borderRadius: '8px',
                            border: '1px solid var(--border-color)',
                            background: 'var(--bg-tertiary)',
                            color: 'var(--text-primary)',
                            fontSize: '0.8125rem',
                            cursor: 'pointer',
                        }}
                    >
                        {SAMPLE_OPTIONS.map(n => (
                            <option key={n} value={n}>sample {n}</option>
                        ))}
                    </select>

                    <button
                        onClick={() => load(true)}
                        className="btn btn-secondary btn-small"
                        disabled={loading}
                        title="Refresh grouping"
                    >
                        <RefreshCw size={14} style={{ animation: loading ? 'spin 1s linear infinite' : 'none' }} />
                    </button>

                    {writable && <button
                        onClick={handleRetryAll}
                        className="btn btn-primary btn-small"
                        disabled={busyKey !== null}
                        title="Move every failed job back to waiting"
                    >
                        <RotateCw size={14} /> Retry all {data.totalFailed.toLocaleString()}
                    </button>}
                </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                {data.groups.map((group) => {
                    const isOpen = expanded === group.key;
                    const share = Math.round((group.count / data.sampled) * 100);
                    const busy = busyKey === group.key;
                    const advice = retryBadge(group.retry);

                    return (
                        <div
                            key={group.key}
                            style={{
                                border: '1px solid var(--border-color)',
                                borderRadius: '8px',
                                padding: '0.75rem',
                                background: 'var(--bg-tertiary)',
                            }}
                        >
                            <div className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
                                <button
                                    onClick={() => setExpanded(isOpen ? null : group.key)}
                                    className="btn btn-secondary btn-small"
                                    style={{ padding: '0.25rem 0.4rem' }}
                                    title={isOpen ? 'Collapse' : 'Show full message'}
                                >
                                    {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                </button>

                                <span className="badge badge-error" style={{ flexShrink: 0 }}>
                                    {group.count.toLocaleString()} · {share}%
                                </span>

                                <code
                                    style={{
                                        flex: 1,
                                        minWidth: '200px',
                                        fontSize: '0.8125rem',
                                        color: 'var(--text-secondary)',
                                        whiteSpace: isOpen ? 'pre-wrap' : 'nowrap',
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        wordBreak: isOpen ? 'break-word' : 'normal',
                                    }}
                                >
                                    {isOpen ? group.message : group.key}
                                </code>

                                {group.known && (
                                    <span className="badge badge-info" style={{ flexShrink: 0, maxWidth: '260px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                                        title={`Your team's note: ${group.known.title}`}>
                                        <BookOpen size={11} style={{ verticalAlign: '-1px' }} /> {group.known.title}
                                    </span>
                                )}

                                {advice && (
                                    <span className={advice.className} style={{ flexShrink: 0 }} title={group.retry.text}>
                                        {advice.label}
                                    </span>
                                )}

                                {writable && <>
                                <button
                                    onClick={() => handleGroupRetry(group)}
                                    className="btn btn-secondary btn-small"
                                    disabled={busyKey !== null}
                                    title={`Retry ${group.ids.length} job(s)`}
                                >
                                    <RotateCw size={14} style={{ animation: busy ? 'spin 1s linear infinite' : 'none' }} />
                                    {' '}Retry {group.ids.length}
                                </button>

                                <button
                                    onClick={() => handleGroupRemove(group)}
                                    className="btn btn-danger btn-small"
                                    disabled={busyKey !== null}
                                    title={`Delete ${group.ids.length} job(s)`}
                                >
                                    <Trash2 size={14} /> {group.ids.length}
                                </button>
                                </>}
                            </div>

                            {isOpen && (
                                <div className="text-xs mt-2" style={{ color: 'var(--text-tertiary)', paddingLeft: '2.25rem' }}>
                                    <KnownCauseNote connectionId={connectionId} queueName={queueName} group={group} canEdit={canNote} onSaved={() => load(false)} />
                                    {advice && (
                                        <div style={{ color: 'var(--text-secondary)', marginBottom: '0.35rem' }}>
                                            <strong>{advice.label}.</strong> {group.retry.text}
                                        </div>
                                    )}
                                    <div>
                                        Job names: {group.jobNames.length ? group.jobNames.join(', ') : 'unknown'}
                                        {' · '}max attempts: {group.maxAttempts}
                                    </div>
                                    <div>
                                        Last failure: {group.lastSeen ? `${formatTimestamp(group.lastSeen)} (${formatRelativeTime(group.lastSeen)})` : 'unknown'}
                                        {group.firstSeen && group.firstSeen !== group.lastSeen &&
                                            ` · oldest in sample: ${formatTimestamp(group.firstSeen)}`}
                                    </div>
                                    <div style={{ marginTop: '0.25rem', wordBreak: 'break-all' }}>
                                        Sample ids: {group.ids.slice(0, 3).join(', ')}
                                        {group.ids.length > 3 && ` +${group.ids.length - 3} more`}
                                    </div>
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>

            <p className="text-xs mt-3" style={{ color: 'var(--text-tertiary)', display: 'flex', alignItems: 'flex-start', gap: '0.5rem' }}>
                <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                Messages are normalized (ids, numbers, emails and URLs replaced) so the same bug groups together.
                Group actions apply to the sampled job ids shown on the button, up to 500 per group and 1000 per request.
            </p>
            {otherNotesBlock}
        </div>
    );
}
