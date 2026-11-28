// The queue board's thinking, kept apart from its drawing: turn the API's
// counts and rates into rows, and into the plain-words verdict at the top of
// the page. Pure (no React, no DOM), so it is unit-tested with the server's
// test runner.

/** 45000 -> "45s", 298000 -> "4m 58s", 7380000 -> "2h 3m". */
export function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    const total = Math.round(ms / 1000);
    if (total < 60) return `${total}s`;
    const minutes = Math.floor(total / 60);
    if (minutes < 60) {
        const seconds = total % 60;
        return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
    }
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

/** A per-minute rate as people say it: 354, 12, 0.4, 0. */
export function formatRate(value) {
    if (!Number.isFinite(value) || value <= 0) return '0';
    if (value >= 10) return Math.round(value).toLocaleString();
    const rounded = Math.round(value * 10) / 10;
    return rounded === 0 ? '<0.1' : String(rounded);
}

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

const STATE_WORDS = {
    paused: 'paused',
    stalled: 'no worker',
    growing: 'falling behind',
    busy: 'long job running',
    draining: 'catching up',
    'keeping-up': 'keeping up',
    idle: 'idle',
};

// Rows that need a person, worst first. Everything else is "fine".
const URGENCY = { blocked: 5, stalled: 4, growing: 3 };

/**
 * One row per queue.
 * @param {string[]} names
 * @param {Record<string, object>} counts     per-queue job counts (queue-stats)
 * @param {Record<string, object>|null} flow  per-queue throughput entry, or null while it loads
 */
export function buildRows(names, counts = {}, flow = null) {
    return names.map((name) => {
        const c = counts[name] || {};
        const t = flow?.[name] || null;
        const paused = Boolean(c.paused ?? t?.paused);
        const blocked = t?.blocked || null;
        const state = blocked ? 'blocked' : paused ? 'paused' : t?.state ?? null;
        const waiting = t?.backlog ? t.backlog.ready : (c.waiting || 0) + (c.prioritized || 0);
        const etaMs = t?.eta?.atNetRateMs ?? null;

        let label = state ? STATE_WORDS[state] || state : '';
        if (state === 'blocked') label = `blocked ${formatDuration(blocked.quietMs)}`;
        else if (state === 'draining' && etaMs) label = `catching up, ${formatDuration(etaMs)} left`;

        return {
            name,
            counts: c,
            inPerMin: t ? t.rate?.addedPerMin ?? 0 : null,
            outPerMin: t ? t.rate?.processedPerMin ?? 0 : null,
            waiting,
            active: c.active || 0,
            delayed: c.delayed || 0,
            failed: c.failed || 0,
            paused,
            state,
            label,
            blocked,
            etaMs,
            needsYou: state in URGENCY,
            quiet: state === 'idle' || (state === null && waiting === 0 && !(c.active > 0)),
        };
    });
}

/** Higher = look at it sooner. The default order of the board. */
export function attentionScore(row) {
    return (URGENCY[row.state] || 0) * 1e12
        + Math.min(row.failed, 999999) * 1e6
        + (row.paused ? 5e5 : 0)
        + Math.min(row.waiting, 99999) * 5
        // Among queues with nothing wrong, the busiest come first. Kept below
        // the weight of a single waiting job.
        + Math.min(row.outPerMin || 0, 9999) / 2500;
}

const queuesWord = (n, verbOne, verbMany) => (n === 1 ? `One queue ${verbOne}.` : `${n} queues ${verbMany}.`);

/**
 * What is happening, in words.
 * @returns {{ tone: 'ok'|'attention'|'bad'|'loading', headline: string,
 *   points: { queue: string, text: string, jobId?: string|null }[],
 *   figures: { label: string, value: string, loud?: boolean }[] }}
 */
export function buildVerdict(rows, { loaded = true, maxPoints = 4 } = {}) {
    const sum = (pick) => rows.reduce((total, row) => total + (pick(row) || 0), 0);
    const waiting = sum((r) => r.waiting);
    const failed = sum((r) => r.failed);

    const figures = [];
    if (loaded) {
        figures.push({ label: 'Arriving', value: `${formatRate(sum((r) => r.inPerMin))} a minute` });
        figures.push({ label: 'Finished', value: `${formatRate(sum((r) => r.outPerMin))} a minute` });
    }

    if (!loaded) {
        figures.push({ label: 'Waiting', value: waiting.toLocaleString() });
        figures.push({ label: 'Failed', value: failed.toLocaleString(), loud: failed > 0 });
        return { tone: 'loading', headline: 'Reading the queues…', points: [], figures };
    }

    const by = (state) => rows.filter((r) => r.state === state).sort((a, b) => b.waiting - a.waiting);
    const blocked = by('blocked');
    const stalled = by('stalled');
    const growing = by('growing');
    const withFailures = rows.filter((r) => r.failed > 0).sort((a, b) => b.failed - a.failed);
    const paused = by('paused');

    const points = [];
    for (const r of blocked) {
        points.push({
            queue: r.name,
            jobId: r.blocked.jobId,
            text: `has finished nothing for ${formatDuration(r.blocked.quietMs)}. ${plural(r.waiting, 'job waits', 'jobs wait')} behind one job.`,
        });
    }
    for (const r of stalled) {
        points.push({
            queue: r.name,
            text: r.waiting === 1
                ? 'has 1 job ready and no worker is taking it.'
                : `has ${r.waiting.toLocaleString()} jobs ready and no worker is taking them.`,
        });
    }
    for (const r of growing) {
        points.push({
            queue: r.name,
            text: `gets ${formatRate(r.inPerMin)} a minute and finishes ${formatRate(r.outPerMin)}. ${plural(r.waiting, 'job is', 'jobs are')} waiting.`,
        });
    }
    for (const r of withFailures) {
        points.push({ queue: r.name, text: `has ${plural(r.failed, 'failed job')}.` });
    }
    for (const r of paused) {
        points.push({
            queue: r.name,
            text: r.waiting > 0 ? `is paused with ${plural(r.waiting, 'job')} waiting.` : 'is paused.',
        });
    }

    let lead = null;
    let tone = 'ok';
    if (blocked.length) {
        lead = queuesWord(blocked.length, 'is blocked', 'are blocked');
        tone = 'bad';
    } else if (stalled.length) {
        lead = queuesWord(stalled.length, 'has no worker', 'have no worker');
        tone = 'bad';
    } else if (growing.length) {
        lead = queuesWord(growing.length, 'is falling behind', 'are falling behind');
        tone = 'attention';
    } else if (failed > 0) {
        lead = failed === 1 ? 'One failed job is waiting for a decision.' : `${failed.toLocaleString()} failed jobs are waiting for a decision.`;
        tone = 'attention';
    } else if (paused.length) {
        lead = queuesWord(paused.length, 'is paused', 'are paused');
        tone = 'attention';
    }

    const moving = rows.some((r) => (r.inPerMin || 0) > 0 || (r.outPerMin || 0) > 0 || r.active > 0);
    let headline;
    if (!lead) {
        headline = rows.length === 0 ? 'No queues here yet.' : moving ? 'Everything is keeping up.' : 'Nothing is happening right now.';
    } else {
        const troubled = new Set(points.map((p) => p.queue));
        const rest = rows.filter((r) => !troubled.has(r.name));
        const restMoving = rest.some((r) => (r.inPerMin || 0) > 0 || (r.outPerMin || 0) > 0 || r.active > 0);
        const tail = rest.length === 0 ? '' : restMoving ? ' Everything else is keeping up.' : ' Everything else is quiet.';
        headline = `${lead}${tail}`;
    }

    figures.push({ label: 'Waiting', value: waiting.toLocaleString(), loud: tone !== 'ok' && waiting > 0 });
    figures.push({ label: 'Failed', value: failed.toLocaleString(), loud: failed > 0 });

    const shown = points.slice(0, maxPoints);
    const hidden = points.length - shown.length;
    return { tone, headline, points: shown, more: hidden > 0 ? hidden : 0, figures };
}

/** Sparkline points for an SVG polyline in a `width` x `height` box. */
export function sparkPoints(values, width = 100, height = 18, pad = 1.5) {
    if (!Array.isArray(values) || values.length < 2) return '';
    // Each line is scaled to its own peak, but never to less than one job a
    // minute: a queue doing 0.4 a minute should not look as lively as one
    // doing 400.
    const max = Math.max(...values, 1);
    const step = (width - pad * 2) / (values.length - 1);
    return values
        .map((v, i) => {
            const x = pad + i * step;
            const y = max > 0 ? height - pad - (Math.max(0, v) / max) * (height - pad * 2) : height - pad;
            return `${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}`;
        })
        .join(' ');
}

/** Pipe height in px: wider pipes carry more jobs a minute. */
export function pipeHeight(rate, maxRate, { min = 9, max = 24 } = {}) {
    if (!(rate > 0) || !(maxRate > 0)) return min;
    return Math.round(min + (max - min) * Math.sqrt(Math.min(1, rate / maxRate)));
}

/** How full a pipe is drawn, in percent. Log scale: 5 jobs show, 1,000 fill it. */
export function pipeFill(waiting, { full = 1000 } = {}) {
    if (!(waiting > 0)) return 0;
    const share = Math.log10(1 + waiting) / Math.log10(1 + full);
    return Math.round(Math.max(8, Math.min(100, share * 100)));
}
