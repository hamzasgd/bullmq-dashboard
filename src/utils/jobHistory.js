// Wording and small rules for the "Jobs by field" panel. Pure, so it is unit-tested.

export const DAY_CHOICES = [1, 7, 30, 90];

export const STATUS_WORDS = {
    waiting: 'Waiting',
    active: 'Running',
    completed: 'Completed',
    failed: 'Failed',
    gone: 'Removed, result not seen',
};

/** Ranges to offer, never longer than the days the queue keeps. */
export function rangeOptions(historyDays) {
    const all = [
        { hours: 1, label: 'last hour' },
        { hours: 24, label: 'last 24 hours' },
        { hours: 24 * 7, label: 'last 7 days' },
        { hours: 24 * 30, label: 'last 30 days' },
        { hours: 24 * 90, label: 'last 90 days' },
    ];
    return all.filter((o) => o.hours <= 24 || o.hours <= historyDays * 24);
}

export function fieldLabel(field) {
    return field === '@name' ? 'Job name' : field;
}

/** Run time as people say it: "40 ms", "2.4s", "3m 10s". Nothing known -> "-". */
export function runTimeText(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '-';
    if (ms < 1000) return `${Math.round(ms)} ms`;
    if (ms < 10000) return `${(ms / 1000).toFixed(1)}s`;
    const total = Math.round(ms / 1000);
    if (total < 60) return `${total}s`;
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

const count = (n) => n.toLocaleString('en-US');
const dateText = (ms) => new Date(ms).toLocaleString('en-US', {
    month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

/**
 * The honest small print under the table: what the numbers do not include.
 * Returns plain sentences, most important first.
 */
export function historyNotes({ status, totals, truncated, fields }) {
    const notes = [];
    if (status.lastError) {
        notes.push(`The last read failed: ${status.lastError}. The numbers may be behind.`);
    }
    if (status.gapAt) {
        notes.push(`Redis dropped some events before the dashboard read them (noticed ${dateText(status.gapAt)}). Jobs from around that time may be missing.`);
    }
    if (totals.unread > 0) {
        notes.push(`${count(totals.unread)} ${totals.unread === 1 ? 'job was' : 'jobs were'} removed from Redis before the dashboard could read ${totals.unread === 1 ? 'its' : 'their'} data, so ${totals.unread === 1 ? 'it has' : 'they have'} no value.`);
    }
    if (totals.gone > 0) {
        notes.push(`${count(totals.gone)} ${totals.gone === 1 ? 'job' : 'jobs'} left Redis without a result the dashboard saw.`);
    }
    if (truncated) {
        notes.push('Only the 50 biggest values are listed.');
    }
    if (fields.length === 1) {
        notes.push('To count by a field of the job data, pick it with "Add columns" in the job list above. Fields are saved for jobs added after you pick them.');
    }
    return notes;
}
