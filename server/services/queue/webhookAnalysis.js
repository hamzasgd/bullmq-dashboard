// Analysis behind the duplicate and payload-diff views. Pure: works on rows
// already read from Redis, so it is unit-tested without one.
import { nestedDiff, previewValue } from './payload.js';

// Group extracted job fields two ways: by delivery id (the same webhook
// processed more than once) and by entity id (several pending events for one
// order). Groups of one are dropped; the rest are sorted biggest first.
// rows: [{ id, state, dedup, entity, topic }] as returned by extractJobFields.
export function groupDuplicates(rows) {
    const byDedup = new Map();
    const byEntity = new Map();
    const topics = {};
    let missingDedupField = 0;

    for (const job of rows) {
        const topic = job.topic || 'unknown';
        topics[topic] = (topics[topic] || 0) + 1;

        if (!job.dedup) {
            missingDedupField += 1;
        } else {
            const key = job.dedup;
            const group = byDedup.get(key) || { key, count: 0, jobIds: [], states: {}, topics: new Set() };
            group.count += 1;
            if (group.jobIds.length < 25) group.jobIds.push(job.id);
            group.states[job.state] = (group.states[job.state] || 0) + 1;
            group.topics.add(topic);
            byDedup.set(key, group);
        }

        if (job.entity) {
            const key = job.entity;
            const group = byEntity.get(key) || { key, count: 0, jobIds: [], topics: {} };
            group.count += 1;
            // Keep enough ids that the payload-diff view has a real sample
            // to work with without re-scanning the queue.
            if (group.jobIds.length < 100) group.jobIds.push(job.id);
            group.topics[topic] = (group.topics[topic] || 0) + 1;
            byEntity.set(key, group);
        }
    }

    const duplicateGroups = [...byDedup.values()]
        .filter(g => g.count > 1)
        .map(g => ({ ...g, topics: [...g.topics] }))
        .sort((a, b) => b.count - a.count);

    const multiEventGroups = [...byEntity.values()]
        .filter(g => g.count > 1)
        .sort((a, b) => b.count - a.count);

    return { topics, missingDedupField, duplicateGroups, multiEventGroups };
}

// Order one entity's payloads by their own updated_at (falling back to
// receivedAt) and diff each against the previous one at the top level.
// Significant fields are opened one level (nestedDiff) so a change confined to
// shipping churn is told apart from a real edit. Sorts `matched` in place.
// matched: [{ jobId, topic, receivedAt, updatedAt, payload, keyStrings }] where
// keyStrings[key] === JSON.stringify(payload[key]).
export function diffPayloadEvents(matched, significantFields, noiseKeys = undefined) {
    // Order by the payload's own updated_at (the true event order), falling
    // back to receivedAt. Ties keep insertion order.
    const ts = (e) => {
        const t = Date.parse(e.updatedAt) || Date.parse(e.receivedAt) || 0;
        return t;
    };
    matched.sort((a, b) => ts(a) - ts(b));

    const significant = new Set(significantFields);
    const fieldChanges = {};
    const nestedChanges = new Map();
    let significantTransitions = 0;
    let churnTransitions = 0;
    const events = [];

    for (let i = 0; i < matched.length; i++) {
        const current = matched[i];
        let changedFields = [];

        if (i > 0) {
            const prev = matched[i - 1];
            const prevStr = prev.keyStrings;
            const currStr = current.keyStrings;
            const keys = new Set([...Object.keys(prevStr), ...Object.keys(currStr)]);
            let sawSignificant = false;

            let sawChurnOnly = false;

            for (const key of keys) {
                if (prevStr[key] === currStr[key]) continue;

                const entry = {
                    field: key,
                    from: previewValue(prev.payload[key]),
                    to: previewValue(current.payload[key]),
                    significant: significant.has(key),
                };
                fieldChanges[key] = (fieldChanges[key] || 0) + 1;

                if (significant.has(key)) {
                    // Open the field up: a change confined to churn sub-keys
                    // (e.g. fulfillable_quantity dropping as items ship) is
                    // not a meaningful change.
                    const nested = nestedDiff(prev.payload[key], current.payload[key], key, 12, noiseKeys);
                    if (nested.length) {
                        entry.nested = nested;
                        entry.churnOnly = nested.every(n => n.noise);

                        for (const change of nested) {
                            const record = nestedChanges.get(change.path)
                                || { path: change.path, field: key, changes: 0, noise: change.noise };
                            record.changes += 1;
                            nestedChanges.set(change.path, record);
                        }
                    } else {
                        // Scalar significant field (e.g. financial_status).
                        entry.churnOnly = false;
                    }

                    if (entry.churnOnly) sawChurnOnly = true;
                    else sawSignificant = true;
                }

                changedFields.push(entry);
            }

            if (sawSignificant) significantTransitions += 1;
            else if (sawChurnOnly) churnTransitions += 1;
        }

        events.push({
            jobId: current.jobId,
            state: current.state,
            topic: current.topic,
            receivedAt: current.receivedAt,
            updatedAt: current.updatedAt,
            changedCount: changedFields.length,
            changedFields: changedFields.sort((a, b) => (b.significant - a.significant)),
        });
    }

    const fieldChangeFrequency = Object.entries(fieldChanges)
        .map(([field, changes]) => ({ field, changes, significant: significant.has(field) }))
        .sort((a, b) => b.changes - a.changes);

    return {
        events,
        fieldChangeFrequency,
        nestedChangeFrequency: [...nestedChanges.values()]
            .sort((a, b) => (a.noise - b.noise) || (b.changes - a.changes)),
        significantTransitions,
        churnTransitions,
    };
}
