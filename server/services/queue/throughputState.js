// What a queue is doing, from its counts and rates. Pure, unit-tested, and the
// one place the Throughput page, alerts and history overlays decide a state.
//
// Backlog means jobs that are ready and waiting for a worker (waiting +
// prioritized; `waiting` already includes a paused queue's list). Delayed jobs
// are scheduled for later and active jobs are being worked on, so neither is
// backlog: counting them flagged a queue with one delayed retry, or one job in
// progress, as "growing".

// Rates within 5% of each other (or 0.1 jobs/min for slow queues) are "the
// same": stream sampling makes a steady queue read 23.06 in vs 23.28 out.
export const STEADY_SHARE = 0.05;
export const STEADY_MIN = 0.1;

export function steadyTolerance(processedPerMin, addedPerMin) {
    return Math.max(STEADY_MIN, STEADY_SHARE * Math.max(processedPerMin || 0, addedPerMin || 0));
}

export function splitBacklog(counts = {}) {
    const ready = (counts.waiting || 0) + (counts.prioritized || 0);
    const scheduled = counts.delayed || 0;
    const running = counts.active || 0;
    return {
        waiting: counts.waiting || 0,
        prioritized: counts.prioritized || 0,
        delayed: scheduled,
        active: running,
        ready,
        scheduled,
        running,
        // waiting + prioritized + delayed + active, as before. Alerts and the
        // stored history keep using it; the Throughput page shows `ready`.
        total: ready + scheduled + running,
    };
}

// States, worst first:
//   paused      the queue is paused
//   stalled     jobs are ready, nothing is running and nothing finished
//   growing     jobs arrive faster than they finish, and some are waiting
//   busy        jobs are ready and running but none finished in the window
//               (long jobs)
//   draining    a backlog that is shrinking
//   keeping-up  nothing waiting, or a steady backlog that is not growing
//   idle        nothing waiting, running or happening
export function classifyQueue({ counts = {}, rate = {}, paused = false, now = Date.now() }) {
    const backlog = splitBacklog(counts);
    const processed = rate.processedPerMin || 0;
    const added = rate.addedPerMin || 0;
    const net = processed - added; // > 0: backlog shrinking
    const tol = steadyTolerance(processed, added);

    let state;
    if (paused) state = 'paused';
    else if (backlog.ready === 0) state = processed > 0 || added > 0 || backlog.running > 0 ? 'keeping-up' : 'idle';
    else if (processed === 0) state = backlog.running > 0 ? 'busy' : 'stalled';
    else if (net > tol) state = 'draining';
    else if (net < -tol) state = 'growing';
    else state = 'keeping-up';

    const atNetRateMs = backlog.ready > 0 && net > tol ? Math.round((backlog.ready / net) * 60000) : null;
    const ignoringIncomingMs = backlog.ready > 0 && processed > 0 ? Math.round((backlog.ready / processed) * 60000) : null;
    return {
        backlog,
        state,
        eta: {
            // Accounts for jobs still arriving; null when nothing is waiting,
            // or the backlog is not shrinking.
            atNetRateMs,
            atNetRateClearedAt: atNetRateMs ? now + atNetRateMs : null,
            // Best case: no new jobs arrive.
            ignoringIncomingMs,
            ignoringIncomingClearedAt: ignoringIncomingMs ? now + ignoringIncomingMs : null,
        },
    };
}

// A queue is BLOCKED when jobs are waiting behind a job that has been running
// far longer than this queue's jobs normally take, and nothing has finished in
// the meantime. One stuck job on a one-at-a-time lane looks like this:
// seen in production: a job waited five minutes on an unanswered HTTP call
// and 145 jobs queued behind it while the lane finished nothing.
//
// All three conditions matter:
//   - jobs are ready: a long job with nobody waiting hurts no one;
//   - the job is slow FOR THIS QUEUE: a queue whose jobs normally run for
//     minutes (imports, resets) is not blocked by one of them. With no typical
//     duration to compare against there is no verdict;
//   - nothing finished recently: with several workers, one slow job does not
//     stop the others, and the queue is not blocked.
export const BLOCKED_MIN_RUNNING_MS = 60 * 1000;
export const BLOCKED_DURATION_FACTOR = 20;

export function detectBlocked({ backlog, longestActive, duration, lastFinishedAt = null, now = Date.now() }) {
    if (!longestActive || !(backlog?.ready > 0)) return null;
    const runningMs = longestActive.runningMs;
    if (!Number.isFinite(runningMs)) return null;
    const typicalMs = duration?.p95Ms ?? duration?.avgMs ?? null;
    if (!Number.isFinite(typicalMs) || typicalMs === null) return null;
    const limitMs = Math.max(BLOCKED_MIN_RUNNING_MS, typicalMs * BLOCKED_DURATION_FACTOR);
    if (runningMs < limitMs) return null;
    const quietMs = Number.isFinite(lastFinishedAt) && lastFinishedAt !== null ? Math.max(0, now - lastFinishedAt) : null;
    if (quietMs !== null && quietMs < BLOCKED_MIN_RUNNING_MS) return null;
    return {
        jobId: longestActive.jobId ?? null,
        runningMs,
        typicalMs,
        // How long since anything finished. When the last finish is older than
        // the sampled window, the stuck job's running time is the best we know.
        quietMs: quietMs === null ? runningMs : Math.min(quietMs, runningMs),
        waiting: backlog.ready,
    };
}

// Little's law: jobs in flight needed to sustain the rate at the duration.
export function estimateConcurrency(processedPerMin, avgMs) {
    if (!avgMs || !(processedPerMin > 0)) return null;
    // Fast jobs give tiny values (3 ms at 94/min = 0.005); keep them above 0
    // so the UI can say "<0.1" instead of "0 in flight".
    const value = (processedPerMin / 60) * (avgMs / 1000);
    return Math.max(0.001, Math.round(value * 1000) / 1000);
}

// Replace a live stats entry's rates and timings with averages from the
// sampler's per-minute history over a longer window. `h` is one queue's
// aggregate (see MetricsService.getThroughputHistory); a queue with no rows
// was idle in every sample. Counts and backlog stay live.
export function applyHistory(q, h, { windowMs, passes, coverageMs, now = Date.now() }) {
    const per = (sum) => (passes > 0 ? Math.round(((sum || 0) / passes) * 100) / 100 : 0);
    const processedPerMin = per(h?.processed_sum);
    const addedPerMin = per(h?.added_sum);
    const failedPerMin = per(h?.failed_sum);
    const minutes = coverageMs / 60000;
    const durationAvgMs = h?.duration_weight ? Math.round(h.duration_weighted_sum / h.duration_weight) : null;
    const rate = {
        addedPerMin,
        completedPerMin: Math.max(0, Math.round((processedPerMin - failedPerMin) * 100) / 100),
        failedPerMin,
        processedPerMin,
        processedPerHour: Math.round(processedPerMin * 60),
        addedPerHour: Math.round(addedPerMin * 60),
        netDrainPerMin: Math.round((processedPerMin - addedPerMin) * 100) / 100,
    };
    const classified = classifyQueue({ counts: q.counts, rate, paused: q.paused, now });
    return {
        ...q,
        ...classified,
        rate,
        window: {
            requestedMs: windowMs,
            effectiveMs: coverageMs,
            truncated: coverageMs < windowMs * 0.9,
            source: 'history',
            samples: passes,
        },
        events: {
            // Estimates from the averaged rates, not counted events.
            estimated: true,
            completed: Math.round(rate.completedPerMin * minutes),
            failed: Math.round(failedPerMin * minutes),
            added: Math.round(addedPerMin * minutes),
        },
        duration: h?.duration_weight
            ? { source: 'history', samples: h.samples, avgMs: durationAvgMs, p95Ms: h.duration_p95_max ?? null, p95IsWorstMinute: true }
            : { ...q.duration, source: q.duration?.source || 'events' },
        wait: h?.wait_p95_max != null
            ? { ...q.wait, p95Ms: h.wait_p95_max, p95IsWorstMinute: true }
            : q.wait,
        estimatedConcurrency: estimateConcurrency(processedPerMin, durationAvgMs ?? q.duration?.avgMs),
    };
}

// Connection-wide totals for the Throughput summary tiles.
export function summarizeThroughput(stats, now = Date.now()) {
    const t = stats.reduce((acc, q) => ({
        ready: acc.ready + (q.backlog.ready || 0),
        scheduled: acc.scheduled + (q.backlog.scheduled || 0),
        running: acc.running + (q.backlog.running || 0),
        backlog: acc.backlog + (q.backlog.total || 0),
        waiting: acc.waiting + (q.backlog.waiting || 0),
        active: acc.active + (q.backlog.active || 0),
        completed: acc.completed + (q.events.completed || 0),
        failed: acc.failed + (q.events.failed || 0),
        added: acc.added + (q.events.added || 0),
        processedPerMin: acc.processedPerMin + (q.rate.processedPerMin || 0),
        addedPerMin: acc.addedPerMin + (q.rate.addedPerMin || 0),
    }), {
        ready: 0, scheduled: 0, running: 0, backlog: 0, waiting: 0, active: 0,
        completed: 0, failed: 0, added: 0, processedPerMin: 0, addedPerMin: 0,
    });
    const round = (n) => Math.round(n * 100) / 100;
    const processedPerMin = round(t.processedPerMin);
    const addedPerMin = round(t.addedPerMin);
    const tol = steadyTolerance(processedPerMin, addedPerMin);
    const net = processedPerMin - addedPerMin;
    // Only queues with jobs waiting decide whether the backlog clears.
    const clearing = stats.filter((q) => q.backlog.ready > 0);
    const slowest = clearing.reduce((max, q) => (q.eta.atNetRateMs === null ? Infinity : Math.max(max, q.eta.atNetRateMs)), 0);
    return {
        ...t,
        processedPerMin,
        addedPerMin,
        processedPerHour: Math.round(processedPerMin * 60),
        netDrainPerMin: round(net),
        // + means the backlog grows: what the "Backlog change / min" tile shows.
        backlogChangePerMin: round(addedPerMin - processedPerMin),
        trend: Math.abs(net) <= tol ? 'steady' : net > 0 ? 'shrinking' : 'growing',
        // When every waiting queue has cleared; null when one of them is not
        // shrinking, 0 when nothing is waiting.
        readyClearsInMs: clearing.length === 0 ? 0 : slowest === Infinity ? null : slowest,
    };
}
