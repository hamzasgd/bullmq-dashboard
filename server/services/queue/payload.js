// Payload inspection helpers: dotted-path reads, field extraction, value
// previews, nested diffs. Pure functions.
import { createHash } from 'node:crypto';

// Sub-keys that churn as an order progresses without changing its economics.
// A significant field (e.g. line_items) whose only nested changes are these is
// fulfillment/shipping progress, not an order edit — so it must not be counted
// as a meaningful change.
export const NESTED_NOISE_KEYS = new Set([
    'fulfillable_quantity',
    'fulfillment_status',
    'fulfillment_line_item_id',
    'fulfillment_service',
    'updated_at',
    'admin_graphql_api_id',
    'current_quantity',
]);

// Read a dotted path (e.g. "payload.id") out of a parsed job data object.
export function readDataPath(obj, path) {
    if (!path) return undefined;
    return path.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
}

// Open up a changed field one level to see *why* it changed. Arrays of
// objects are matched by id (falling back to index) so we report a stable
// path like "line_items[].fulfillable_quantity" rather than "line_items".
// Identical paths across elements are collapsed into one entry with a count.
export function nestedDiff(prev, curr, field, limit = 12, noiseKeys = NESTED_NOISE_KEYS) {
    const isObj = (v) => v !== null && typeof v === 'object';
    const grouped = new Map();

    const record = (path, from, to, noise) => {
        const existing = grouped.get(path);
        if (existing) {
            existing.elements += 1;
            return;
        }
        if (grouped.size >= limit) return;
        grouped.set(path, { path, from, to, noise, elements: 1 });
    };

    if (Array.isArray(prev) || Array.isArray(curr)) {
        const a = Array.isArray(prev) ? prev : [];
        const b = Array.isArray(curr) ? curr : [];

        // A different number of elements is structural (item added/removed),
        // never churn.
        if (a.length !== b.length) {
            record(`${field}[]`, `${a.length} item(s)`, `${b.length} item(s)`, false);
            return [...grouped.values()];
        }

        const keyOf = (el, i) => (isObj(el) && el.id !== undefined ? `id:${el.id}` : `#${i}`);
        const bMap = new Map(b.map((el, i) => [keyOf(el, i), el]));

        for (let i = 0; i < a.length; i++) {
            const el = a[i];
            const other = bMap.get(keyOf(el, i));

            if (other === undefined) {
                record(`${field}[]`, 'element', 'replaced', false);
                continue;
            }
            if (isObj(el) && isObj(other)) {
                for (const key of new Set([...Object.keys(el), ...Object.keys(other)])) {
                    if (JSON.stringify(el[key]) !== JSON.stringify(other[key])) {
                        record(
                            `${field}[].${key}`,
                            previewValue(el[key]),
                            previewValue(other[key]),
                            noiseKeys.has(key)
                        );
                    }
                }
            } else if (JSON.stringify(el) !== JSON.stringify(other)) {
                record(`${field}[]`, previewValue(el), previewValue(other), false);
            }
        }
        return [...grouped.values()];
    }

    if (isObj(prev) || isObj(curr)) {
        const a = isObj(prev) ? prev : {};
        const b = isObj(curr) ? curr : {};
        for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
            if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) {
                record(
                    `${field}.${key}`,
                    previewValue(a[key]),
                    previewValue(b[key]),
                    noiseKeys.has(key)
                );
            }
        }
        return [...grouped.values()];
    }

    // Scalar: nothing to open up.
    return [];
}

// Compact, type-aware preview of a payload value for diff display.
export function previewValue(value) {
    if (value === undefined) return '(absent)';
    if (value === null) return 'null';
    if (Array.isArray(value)) return `[${value.length} item${value.length === 1 ? '' : 's'}]`;
    if (typeof value === 'object') return '{object}';
    const str = JSON.stringify(value);
    return str.length > 80 ? `${str.slice(0, 77)}...` : str;
}

// Same result as FIELD_EXTRACT_SCRIPT's read(): only scalars are returned
// (objects/arrays/null/'' read as missing), @name is the job name and @data
// is the SHA-1 of the raw data string.
export function readJobField(path, rawData, parsedData, name) {
    if (path === '@name') return name || null;
    if (path === '@data') return rawData ? createHash('sha1').update(rawData).digest('hex') : null;
    if (!path || parsedData === undefined) return null;
    const v = readDataPath(parsedData, path);
    if (v === undefined || v === null || v === '' || typeof v === 'object') return null;
    return String(v);
}

export function parseJobData(raw) {
    if (!raw) return undefined;
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : undefined;
    } catch {
        return undefined;
    }
}
