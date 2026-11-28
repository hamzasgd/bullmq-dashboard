// Extra job-list columns read from each job's data. Pure, so it is unit-tested.
//
// The dashboard knows no payload field by name. A column exists only because
// someone picked its path for that queue (stored in the queue's profile).

export const MAX_COLUMNS = 4;
const PATH_RE = /^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/;
const MAX_CELL = 48;

/** Read a dotted path ("customer.id") out of a job's data. */
export function readPath(data, path) {
    let value = data;
    for (const key of String(path).split('.')) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
        if (!Object.hasOwn(value, key)) return undefined;
        value = value[key];
    }
    return value;
}

/** Text for a table cell, or null when the job has nothing at that path. */
export function cellText(value) {
    if (value === undefined || value === null || value === '') return null;
    let text;
    if (typeof value === 'object') {
        text = Array.isArray(value) ? `[${value.length} items]` : '{...}';
    } else {
        text = String(value);
    }
    return text.length > MAX_CELL ? `${text.slice(0, MAX_CELL - 1)}…` : text;
}

/** Column heading: the last part of the path ("customer.id" -> "id" is vague, so keep two parts). */
export function columnLabel(path) {
    return String(path).split('.').slice(-2).join('.');
}

/** "a, b.c" -> { columns } or { error } in plain words. */
export function parseColumns(text) {
    const columns = [...new Set(String(text).split(',').map((s) => s.trim()).filter(Boolean))];
    if (columns.length > MAX_COLUMNS) return { error: `Pick at most ${MAX_COLUMNS} fields.` };
    const bad = columns.find((c) => !PATH_RE.test(c));
    if (bad) return { error: `"${bad}" is not a field path. Use names joined by dots, like customer.id.` };
    return { columns };
}

const isShortScalar = (v) => (typeof v === 'string' && v.length > 0 && v.length <= 80)
    || typeof v === 'number' || typeof v === 'boolean';

/**
 * Fields worth offering as columns, from the jobs now on screen: short plain
 * values, two levels deep at most, present in at least half of the jobs.
 * Fields that repeat across jobs (a tenant, a type) come before ones that are
 * different on every job (an id), because those are the ones people group by.
 */
export function suggestColumns(jobs, taken = [], limit = 8) {
    const seen = new Map(); // path -> { count, values:Set }
    const note = (path, value) => {
        if (!isShortScalar(value) || !PATH_RE.test(path)) return;
        const entry = seen.get(path) || { count: 0, values: new Set() };
        entry.count += 1;
        entry.values.add(String(value));
        seen.set(path, entry);
    };
    let withData = 0;
    for (const job of jobs || []) {
        const data = job?.data;
        if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
        withData += 1;
        for (const [key, value] of Object.entries(data)) {
            if (value && typeof value === 'object' && !Array.isArray(value)) {
                for (const [sub, inner] of Object.entries(value)) note(`${key}.${sub}`, inner);
            } else {
                note(key, value);
            }
        }
    }
    if (withData === 0) return [];
    return [...seen.entries()]
        .filter(([path, e]) => !taken.includes(path) && e.count * 2 >= withData)
        .map(([path, e]) => ({ path, repeats: e.count - e.values.size, count: e.count }))
        .sort((a, b) => b.repeats - a.repeats || b.count - a.count || a.path.localeCompare(b.path))
        .slice(0, limit)
        .map((e) => e.path);
}
