// Service-level objectives over the sampler's per-minute snapshots. Pure: the
// caller passes the snapshot rows, so this is unit-tested.
//
// A rule says "for <queue>, <metric> should be <= (or >=) <threshold> in
// <objective>% of samples over the last <window> hours". Every sample is good
// or bad; the error budget is the share of samples allowed to be bad
// (100 - objective). budgetUsed = bad share / budget, so 1 means the objective
// is exactly met and anything above is a breach.

export const SLO_METRICS = {
    wait_p95_ms: {
        label: 'p95 wait before processing', unit: 'ms', better: 'lower',
        value: (r) => r.wait_p95_ms,
    },
    duration_p95_ms: {
        label: 'p95 processing time', unit: 'ms', better: 'lower',
        value: (r) => r.duration_p95_ms,
    },
    failure_rate_pct: {
        label: 'failure rate', unit: '%', better: 'lower',
        value: (r) => (r.processed_per_min > 0 ? (r.failed_per_min / r.processed_per_min) * 100 : null),
    },
    backlog: {
        label: 'backlog (waiting + active + delayed)', unit: 'jobs', better: 'lower',
        value: (r) => r.backlog,
    },
    // Floors only matter while there is work to do: an empty queue processing
    // nothing is healthy.
    processed_per_min: {
        label: 'jobs processed per minute while backlogged', unit: 'jobs/min', better: 'higher',
        value: (r) => (r.backlog > 0 ? r.processed_per_min : null),
    },
    workers: {
        label: 'connected workers while backlogged', unit: 'workers', better: 'higher',
        value: (r) => (r.backlog > 0 && r.workers !== null && r.workers !== undefined ? r.workers : null),
    },
};

// A rule's queue: an exact name, "*" for every queue, or a pattern where "*"
// matches any characters ("emails-shard-*"). Returns a predicate.
export function queueMatcher(pattern) {
    if (pattern === '*') return () => true;
    if (!pattern.includes('*')) return (name) => name === pattern;
    const re = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    return (name) => re.test(name);
}

export const MIN_SAMPLES = 5;
export const AT_RISK_BUDGET = 0.75;
// Fast burn: the last hour alone spent at least 5% of the window's whole budget
// (and at least twice the sustainable rate). Scaled by the window so it can
// fire for loose objectives too: at 90% the most an hour can burn is 10x.
export const FAST_BURN_BUDGET_SHARE = 0.05;
export const MIN_FAST_BURN = 2;
export function fastBurnThreshold(windowHours) {
    return Math.max(MIN_FAST_BURN, FAST_BURN_BUDGET_SHARE * windowHours);
}
const HOUR = 3600000;

export function isGood(metric, value, threshold) {
    return SLO_METRICS[metric].better === 'lower' ? value <= threshold : value >= threshold;
}

// samples: snapshot rows ({ captured_at, ...columns }) for one queue.
export function evaluateSlo(samples, rule, now) {
    const def = SLO_METRICS[rule.metric];
    const from = now - rule.window_hours * HOUR;
    const budget = (100 - rule.objective) / 100;

    let total = 0;
    let bad = 0;
    let recentTotal = 0;
    let recentBad = 0;
    let current = null;
    let lastAt = null;
    for (const row of samples) {
        if (row.captured_at < from || row.captured_at > now) continue;
        const v = def.value(row);
        if (v === null || v === undefined || Number.isNaN(v)) continue;
        const good = isGood(rule.metric, v, rule.threshold);
        total += 1;
        if (!good) bad += 1;
        if (row.captured_at >= now - HOUR) {
            recentTotal += 1;
            if (!good) recentBad += 1;
        }
        if (lastAt === null || row.captured_at >= lastAt) { lastAt = row.captured_at; current = v; }
    }

    const round = (n, d = 2) => (n === null ? null : Math.round(n * 10 ** d) / 10 ** d);
    if (total < MIN_SAMPLES) {
        return { status: 'no-data', samples: total, attainedPct: null, budgetUsed: null, burnRate1h: null, current: round(current) };
    }
    const attainedPct = ((total - bad) / total) * 100;
    const budgetUsed = bad / total / budget;
    const burnRate1h = recentTotal >= MIN_SAMPLES ? recentBad / recentTotal / budget : null;

    let status = 'ok';
    if (budgetUsed >= 1) status = 'breached';
    else if (budgetUsed >= AT_RISK_BUDGET || (burnRate1h !== null && recentTotal >= 10 && burnRate1h >= fastBurnThreshold(rule.window_hours))) status = 'at-risk';

    return {
        status,
        samples: total,
        attainedPct: round(attainedPct, 3),
        budgetUsed: round(budgetUsed, 4),
        burnRate1h: round(burnRate1h),
        current: round(current),
    };
}

// Notify when things get worse into at-risk / breached, and when they recover
// to ok. Not on breached -> at-risk (still unhealthy, avoids flapping), and
// never for no-data.
export function shouldNotify(from, to) {
    if (from === to || to === 'no-data') return false;
    if (to === 'breached') return true;
    if (to === 'at-risk') return from !== 'breached';
    if (to === 'ok') return from === 'at-risk' || from === 'breached';
    return false;
}

const RULE_LIMITS = { minWindow: 1, maxWindow: 168, minObjective: 50, maxObjective: 99.99 };

// Validate a rule from the API. Returns { rule } or { error }.
export function normalizeSloRule(input) {
    if (!input || typeof input !== 'object') return { error: 'Rule must be an object' };
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 100) return { error: 'name is required (up to 100 characters)' };
    const queueName = typeof input.queueName === 'string' ? input.queueName.trim() : '';
    if (!queueName) return { error: 'queueName is required ("*" for every queue)' };
    if (!Object.hasOwn(SLO_METRICS, input.metric)) return { error: `metric must be one of: ${Object.keys(SLO_METRICS).join(', ')}` };
    const threshold = Number(input.threshold);
    if (!Number.isFinite(threshold) || threshold < 0) return { error: 'threshold must be a number >= 0' };
    const objective = Number(input.objective);
    if (!Number.isFinite(objective) || objective < RULE_LIMITS.minObjective || objective > RULE_LIMITS.maxObjective) {
        return { error: `objective must be a percentage from ${RULE_LIMITS.minObjective} to ${RULE_LIMITS.maxObjective}` };
    }
    const windowHours = Number(input.windowHours);
    if (!Number.isInteger(windowHours) || windowHours < RULE_LIMITS.minWindow || windowHours > RULE_LIMITS.maxWindow) {
        return { error: `windowHours must be a whole number from ${RULE_LIMITS.minWindow} to ${RULE_LIMITS.maxWindow} (raw samples are kept 7 days)` };
    }
    let webhookUrl = null;
    if (input.webhookUrl) {
        try {
            const u = new URL(String(input.webhookUrl));
            if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error();
            webhookUrl = u.toString();
        } catch {
            return { error: 'webhookUrl must be an http(s) URL' };
        }
    }
    return {
        rule: {
            name,
            queueName,
            metric: input.metric,
            threshold,
            objective,
            windowHours,
            enabled: input.enabled !== false,
            notifySlack: input.notifySlack !== false,
            webhookUrl,
        },
    };
}
