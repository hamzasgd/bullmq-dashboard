// Throughput statistics over BullMQ's event stream. Pure functions.

export function percentile(sortedValues, p) {
    if (sortedValues.length === 0) return null;
    const index = Math.min(
        sortedValues.length - 1,
        Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1)
    );
    return sortedValues[index];
}

export function summarize(values) {
    if (values.length === 0) {
        return { samples: 0, avgMs: null, p50Ms: null, p95Ms: null, minMs: null, maxMs: null };
    }
    const sorted = [...values].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    return {
        samples: sorted.length,
        avgMs: Math.round(sum / sorted.length),
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        minMs: sorted[0],
        maxMs: sorted[sorted.length - 1],
    };
}

export function eventField(fields, name) {
    for (let i = 0; i < fields.length; i += 2) {
        if (fields[i] === name) return fields[i + 1];
    }
    return undefined;
}

// How far back the sampler's "recent" wait should look: the time since the last
// sample that was actually stored, never more than the sample window (older
// events are not read) and never less than a second.
export function recentWaitWindow(now, previousAt, windowMs) {
    if (!Number.isFinite(previousAt) || previousAt >= now) return windowMs;
    return Math.max(1000, Math.min(windowMs, now - previousAt));
}

// Turn one queue's raw event-stream sample into counts, rates and timings.
// BullMQ writes every state transition to `bull:<queue>:events` (a capped
// stream), which is the only throughput source that still works when the
// worker is configured with removeOnComplete.
export function analyzeEventSample(entries, firstStreamEntry, { windowMs, maxEntries, includeSeries, now, recentWaitMs = null }) {
    const counts = { added: 0, completed: 0, failed: 0, stalled: 0, delayed: 0 };
    const finishedAt = new Map();
    const startedAt = new Map();      // latest attempt start (pairs with its finish)
    const firstStartedAt = new Map(); // first attempt start (for queue wait)
    const addedAt = new Map();
    const series = new Map();

    let oldestSampled = null;
    let newestSampled = null;
    // Newest completed/failed event in the sample: "when did this queue last
    // finish anything". Null when nothing finished inside the window.
    let lastFinishedAt = null;

    // entries arrive newest-first.
    for (const [id, fields] of entries) {
        const ts = Number(String(id).split('-')[0]);
        if (!Number.isFinite(ts)) continue;
        if (newestSampled === null) newestSampled = ts;
        oldestSampled = ts;

        const event = eventField(fields, 'event');
        const jobId = eventField(fields, 'jobId');

        if (event in counts) counts[event] += 1;

        if (event === 'completed' || event === 'failed') {
            if (lastFinishedAt === null) lastFinishedAt = ts;
            if (jobId && !finishedAt.has(jobId)) finishedAt.set(jobId, ts);
        } else if (event === 'active') {
            if (jobId && !startedAt.has(jobId)) startedAt.set(jobId, ts);
            // Newest-first, so the last write is the earliest attempt.
            if (jobId) firstStartedAt.set(jobId, ts);
        } else if (event === 'added') {
            if (jobId && !addedAt.has(jobId)) addedAt.set(jobId, ts);
        }

        if (includeSeries && (event === 'completed' || event === 'failed' || event === 'added')) {
            const minute = Math.floor(ts / 60000) * 60000;
            const bucket = series.get(minute) || { minute, completed: 0, failed: 0, added: 0 };
            bucket[event] += 1;
            series.set(minute, bucket);
        }
    }

    // Processing time: pair each active event with the completion of the
    // same job. Jobs whose active event predates the window stay unpaired.
    const durations = [];
    for (const [jobId, startTs] of startedAt) {
        const endTs = finishedAt.get(jobId);
        if (endTs !== undefined && endTs >= startTs) durations.push(endTs - startTs);
    }

    // Queue wait: added -> FIRST active, for jobs that did both inside the
    // window. Using the latest attempt counted retries and their backoff as
    // "waiting to start" (a job retried 7 times looked like it waited minutes).
    //
    // waitRecent keeps only jobs that STARTED in the last recentWaitMs. The
    // minute sampler reads a 5-minute window every minute, so without this one
    // slow start is reported by five samples in a row and a queue looks slow
    // for four minutes after its backlog is gone. With recentWaitMs set to the
    // time since the previous sample, each start is counted by one sample.
    const waits = [];
    const recentWaits = [];
    const recentFrom = recentWaitMs > 0 ? now - recentWaitMs : null;
    for (const [jobId, arrivalTs] of addedAt) {
        const startTs = firstStartedAt.get(jobId);
        if (startTs === undefined || startTs < arrivalTs) continue;
        waits.push(startTs - arrivalTs);
        if (recentFrom !== null && startTs > recentFrom) recentWaits.push(startTs - arrivalTs);
    }

    // Rate denominator. Using the span between sampled events would inflate
    // the rate for a queue that burst once and then went idle, so the window
    // runs to "now" and only starts later when data is genuinely missing:
    // either the COUNT cap truncated the sample or the stream was trimmed.
    const requestedStart = now - windowMs;
    const truncatedByCount = entries.length >= maxEntries;
    const streamStart = firstStreamEntry
        ? Number(String(firstStreamEntry[0]).split('-')[0])
        : null;

    let effectiveStart = requestedStart;
    if (truncatedByCount && oldestSampled !== null) {
        effectiveStart = Math.max(effectiveStart, oldestSampled);
    }
    if (Number.isFinite(streamStart) && streamStart > effectiveStart) {
        effectiveStart = streamStart;
    }

    const effectiveMs = Math.max(now - effectiveStart, 1000);
    const minutes = effectiveMs / 60000;
    const perMin = (n) => Math.round((n / minutes) * 100) / 100;

    const processed = counts.completed + counts.failed;
    const processedPerMin = perMin(processed);
    const addedPerMin = perMin(counts.added);

    return {
        window: {
            requestedMs: windowMs,
            effectiveMs,
            truncated: truncatedByCount || (Number.isFinite(streamStart) && streamStart > requestedStart),
            sampledEvents: entries.length,
            newestEventAt: newestSampled,
            oldestEventAt: oldestSampled,
        },
        events: counts,
        lastFinishedAt,
        rate: {
            addedPerMin,
            completedPerMin: perMin(counts.completed),
            failedPerMin: perMin(counts.failed),
            processedPerMin,
            processedPerHour: Math.round(processedPerMin * 60),
            addedPerHour: Math.round(addedPerMin * 60),
            netDrainPerMin: Math.round((processedPerMin - addedPerMin) * 100) / 100,
        },
        duration: { source: durations.length ? 'events' : null, ...summarize(durations) },
        wait: summarize(waits),
        waitRecent: recentFrom !== null ? summarize(recentWaits) : null,
        series: includeSeries
            ? [...series.values()].sort((a, b) => a.minute - b.minute)
            : undefined,
    };
}
