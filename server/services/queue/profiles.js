// Per-queue diagnostic profiles: which job fields the duplicate scan and the
// payload diff read. Pure (no Redis, no database) so it is unit-tested.
//
// Field paths are dotted paths into the job's `data` ("payload.id"), plus two
// special tokens that work on any BullMQ queue without knowing its payload:
//   @name  the job name (job.name)
//   @data  a SHA-1 of the whole serialized `data`, so jobs with identical
//          payloads group together as duplicates
import { NESTED_NOISE_KEYS } from './payload.js';
import { normalizeHistoryDays, MAX_HISTORY_DAYS } from './historyEvents.js';

export const SPECIAL_PATHS = ['@name', '@data'];

export const PRESETS = {
    // Works on any queue. Duplicates = byte-identical payloads; no entity
    // grouping until the user names the field that identifies "the same thing".
    generic: {
        label: 'Generic',
        dedupField: '@data',
        entityField: '',
        topicField: '@name',
        payloadField: '',
        orderByPath: '',
        significantFields: [],
        noiseKeys: ['updated_at', 'updatedAt'],
        columns: [],
    },
    // Shopify webhooks enqueued as { webhookId, webhookTopic, payload }.
    // Exactly the defaults the dashboard shipped with before profiles existed.
    'shopify-webhook': {
        label: 'Shopify webhook',
        dedupField: 'webhookId',
        entityField: 'payload.id',
        topicField: 'webhookTopic',
        payloadField: 'payload',
        orderByPath: 'payload.updated_at',
        significantFields: ['financial_status', 'total_price', 'current_total_price',
            'total_discounts', 'refunds', 'cancelled_at', 'line_items'],
        noiseKeys: [...NESTED_NOISE_KEYS],
        columns: [],
    },
};

export const PROFILE_FIELDS = ['dedupField', 'entityField', 'topicField', 'payloadField', 'orderByPath'];
export const PROFILE_LISTS = ['significantFields', 'noiseKeys'];

const PATH_RE = /^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/;
const KEY_RE = /^[A-Za-z0-9_$-]+$/;
const MAX_LIST = 50;
// Extra job-list columns read from each job's data. The dashboard knows no
// payload field by name: a column exists only because someone picked its path.
export const MAX_COLUMNS = 4;

// Validate and normalise a profile from the API. Unknown keys are dropped;
// missing ones come from the preset it names (default: generic).
// Returns { profile } or { error }.
export function normalizeProfile(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { error: 'Profile must be an object' };
    }
    const preset = input.preset ?? 'generic';
    if (!Object.hasOwn(PRESETS, preset) && preset !== 'custom') {
        return { error: `Unknown preset "${preset}"` };
    }
    const base = PRESETS[preset] || PRESETS.generic;
    const profile = { preset };

    for (const field of PROFILE_FIELDS) {
        const raw = input[field] ?? base[field];
        if (typeof raw !== 'string') return { error: `${field} must be text` };
        const value = raw.trim();
        // payloadField and orderByPath read data, never a special token.
        const allowSpecial = field === 'dedupField' || field === 'entityField' || field === 'topicField';
        if (value && !(allowSpecial && SPECIAL_PATHS.includes(value)) && !PATH_RE.test(value)) {
            return { error: `${field} "${value}" is not a field path (use letters, digits, _ - $ and dots${allowSpecial ? ', or @name / @data' : ''})` };
        }
        profile[field] = value;
    }

    for (const list of PROFILE_LISTS) {
        const raw = input[list] ?? base[list];
        if (!Array.isArray(raw)) return { error: `${list} must be a list` };
        const values = [...new Set(raw.map((v) => (typeof v === 'string' ? v.trim() : v)).filter((v) => v !== ''))];
        if (values.length > MAX_LIST) return { error: `${list} can hold at most ${MAX_LIST} entries` };
        const bad = values.find((v) => typeof v !== 'string' || !KEY_RE.test(v));
        if (bad !== undefined) return { error: `${list} entry "${bad}" must be a single key name` };
        profile[list] = values;
    }

    const rawColumns = input.columns ?? base.columns ?? [];
    if (!Array.isArray(rawColumns)) return { error: 'columns must be a list' };
    const columns = [...new Set(rawColumns.map((v) => (typeof v === 'string' ? v.trim() : v)).filter((v) => v !== ''))];
    if (columns.length > MAX_COLUMNS) return { error: `columns can hold at most ${MAX_COLUMNS} entries` };
    const badColumn = columns.find((v) => typeof v !== 'string' || !PATH_RE.test(v));
    if (badColumn !== undefined) {
        return { error: `columns entry "${badColumn}" is not a field path (use letters, digits, _ - $ and dots)` };
    }
    profile.columns = columns;

    // Days of saved job history for this queue. 0 = nothing is saved.
    const historyDays = normalizeHistoryDays(input.historyDays);
    if (historyDays === null) return { error: `historyDays must be a whole number from 0 to ${MAX_HISTORY_DAYS}` };
    profile.historyDays = historyDays;

    return { profile };
}

export function presetProfile(name) {
    return normalizeProfile({ preset: name }).profile;
}

// Pick a preset from a handful of parsed job `data` objects. Shopify webhook
// jobs are recognised by their envelope; everything else is generic. A
// majority is required so one odd job can't flip the whole queue.
export function detectPreset(samples) {
    const objects = samples.filter((d) => d && typeof d === 'object' && !Array.isArray(d));
    if (objects.length === 0) return 'generic';
    const shopify = objects.filter((d) =>
        d.webhookId !== undefined
        && typeof d.webhookTopic === 'string'
        && d.payload && typeof d.payload === 'object'
    ).length;
    return shopify * 2 > objects.length ? 'shopify-webhook' : 'generic';
}
