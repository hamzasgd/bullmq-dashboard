// Duplicate and payload-diff diagnostics. Which fields they read comes from
// the queue's profile (profiles.js): a Shopify webhook queue, or any other.
import connectionManager from '../ConnectionManager.js';
import { queueKey, resolvePrefix, DEFAULT_PREFIX } from './keys.js';
import { readDataPath, readJobField, parseJobData as parseData } from './payload.js';
import { groupDuplicates, diffPayloadEvents } from './webhookAnalysis.js';
import { FIELD_EXTRACT_SCRIPT } from './luaScripts.js';
import { detectPreset, presetProfile } from './profiles.js';

export const diagnosticMethods = {
    // Extract a few small fields from many jobs without transferring their full
    // payloads. Webhook jobs carry the whole entity (an order payload can be
    // tens of KB), so pulling `data` for a 1000-job sample means megabytes over
    // the wire — that is what made scanning time out on a busy remote Redis.
    // This decodes each payload inside Redis and returns only the fields asked
    // for. Falls back to plain HGET if scripting is unavailable.
    async extractJobFields(redis, queueName, ids, paths, { deadline = null, prefix = DEFAULT_PREFIX } = {}) {
        const [dedupPath, entityPath, topicPath] = paths;
        const out = [];
        const batchSize = 50;
        let budgetHit = false;
        let useScript = this.fieldScriptSupported !== false;

        for (let offset = 0; offset < ids.length; offset += batchSize) {
            if (deadline && Date.now() > deadline) { budgetHit = true; break; }
            const batch = ids.slice(offset, offset + batchSize);
            const keys = batch.map(ref => queueKey(queueName, ref.id, prefix));

            if (useScript) {
                try {
                    const flat = await redis.eval(
                        FIELD_EXTRACT_SCRIPT,
                        keys.length,
                        ...keys,
                        dedupPath || '', entityPath || '', topicPath || ''
                    );
                    batch.forEach((ref, i) => {
                        out.push({
                            id: ref.id,
                            state: ref.state,
                            dedup: flat[i * 3] || null,
                            entity: flat[i * 3 + 1] || null,
                            topic: flat[i * 3 + 2] || null,
                        });
                    });
                    continue;
                } catch (error) {
                    // Managed providers can disable EVAL; degrade once and stay
                    // on the slower path for the rest of this process.
                    console.warn(`[QueueManager] Field-extract script unavailable, falling back: ${error.message}`);
                    this.fieldScriptSupported = false;
                    useScript = false;
                }
            }

            const pipeline = redis.pipeline();
            for (const key of keys) pipeline.hmget(key, 'data', 'name');
            const results = await pipeline.exec();
            results.forEach(([err, row], i) => {
                // A job that no longer exists (removed since its id was read).
                if (err || !row || (row[0] === null && row[1] === null)) return;
                const [data, name] = row;
                const parsed = parseData(data);
                const val = (p) => readJobField(p, data, parsed, name);
                out.push({
                    id: batch[i].id,
                    state: batch[i].state,
                    dedup: val(dedupPath),
                    entity: val(entityPath),
                    topic: val(topicPath),
                });
            });
        }

        return { rows: out, budgetHit };
    },

    // Pick a preset for a queue with no saved profile by sampling a few jobs.
    // Cheap: at most `sample` HGETs of `data`, newest first across states.
    async detectQueuePreset(connectionId, queueName, config, { sample = 10 } = {}) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const ids = [];
        for (const state of ['waiting', 'failed', 'delayed', 'active', 'completed']) {
            if (ids.length >= sample) break;
            ids.push(...await this.fetchIdRange(redis, queueName, state, 0, sample - ids.length - 1, prefix));
        }
        if (ids.length === 0) return { preset: 'generic', sampled: 0 };

        const pipeline = redis.pipeline();
        for (const id of ids) pipeline.hget(queueKey(queueName, id, prefix), 'data');
        const results = await pipeline.exec();
        const samples = results.map(([err, raw]) => (err ? undefined : parseData(raw)));
        return { preset: detectPreset(samples), sampled: ids.length };
    },

    // Diagnose duplicate processing and out-of-order risk. Two independent
    // problems are surfaced, using the fields named by the queue's profile:
    //   1. the same dedup value in more than one job  -> at-least-once delivery
    //      or a stalled re-run being processed twice (with @data: the exact
    //      same payload enqueued more than once)
    //   2. the same entity with several pending jobs at once -> events that
    //      must be serialized are sitting in the queue together
    // Completed jobs are usually removed, so this reflects the live/failed set.
    async getDuplicateAnalysis(connectionId, queueName, config, {
        sampleSize = 1000,
        profile = presetProfile('generic'),
    } = {}) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const states = ['waiting', 'active', 'delayed', 'failed'];
        const { dedupField, entityField, topicField } = profile;

        const refs = [];
        for (const state of states) {
            const ids = await this.fetchIdRange(redis, queueName, state, 0, sampleSize - 1, prefix);
            for (const id of ids) refs.push({ id, state });
        }

        const fields = { dedupField, entityField, topicField };
        if (refs.length === 0) {
            return {
                queue: queueName, sampled: 0, requested: 0, partial: false, states, topics: {}, fields, profile,
                duplicateDeliveries: { count: 0, affectedJobs: 0, groups: [] },
                multiEventEntities: { count: 0, groups: [] },
                missingDedupField: 0,
            };
        }

        // Extract just the three fields we need, inside Redis, under a wall-clock
        // budget so a congested link returns a labelled partial sample instead of
        // running until the client gives up.
        const { rows, budgetHit } = await this.extractJobFields(
            redis, queueName, refs, [dedupField, entityField, topicField],
            { deadline: Date.now() + 15000, prefix }
        );

        const { topics, missingDedupField, duplicateGroups, multiEventGroups } = groupDuplicates(rows);

        return {
            queue: queueName,
            sampled: rows.length,
            requested: refs.length,
            // True when the budget cut the scan short: counts describe the jobs
            // actually read, not the whole queue.
            partial: budgetHit || rows.length < refs.length,
            states,
            topics,
            fields,
            profile,
            duplicateDeliveries: {
                count: duplicateGroups.length,
                affectedJobs: duplicateGroups.reduce((sum, g) => sum + g.count, 0),
                groups: duplicateGroups.slice(0, 100),
            },
            multiEventEntities: {
                count: multiEventGroups.length,
                groups: multiEventGroups.slice(0, 100),
            },
            missingDedupField,
        };
    },

    // Answer "why does this entity have N events / what actually changed?".
    // Pulls the given jobs, orders them by the profile's orderByPath (falling
    // back to when each job was added), and diffs consecutive payloads at the
    // top level. Returns which fields ever change and how often a significant
    // field changes — the number that decides whether the flood is safe to
    // collapse with a version guard.
    async getJobPayloadDiff(connectionId, queueName, config, jobIds, {
        profile = presetProfile('generic'),
    } = {}) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const { topicField, payloadField, entityField, orderByPath, significantFields } = profile;
        const noiseKeys = new Set(profile.noiseKeys);
        const ids = [...new Set((jobIds || []).map(String))].slice(0, 200);

        // Fetch only these jobs' data — supplied by the duplicate scan, so we
        // never re-scan the queue. Small pipelines with a wall-clock budget so a
        // slow/congested remote link degrades to a partial sample, not a hang.
        const matched = [];
        const batchSize = 25;
        const deadline = Date.now() + 10000;
        let fetched = 0;
        let budgetHit = false;

        // Ordering value as an ISO string (diffPayloadEvents uses Date.parse):
        // accepts ISO dates and epoch milliseconds.
        const asDate = (v) => {
            if (v === undefined || v === null || v === '') return null;
            const n = typeof v === 'number' ? v : (/^\d+$/.test(String(v)) ? Number(v) : null);
            if (n !== null) {
                const d = new Date(n);
                return Number.isNaN(d.getTime()) ? null : d.toISOString();
            }
            return String(v);
        };

        for (let offset = 0; offset < ids.length; offset += batchSize) {
            if (Date.now() > deadline) { budgetHit = true; break; }
            const batch = ids.slice(offset, offset + batchSize);
            fetched += batch.length;

            const pipeline = redis.pipeline();
            for (const id of batch) pipeline.hmget(queueKey(queueName, id, prefix), 'data', 'name', 'timestamp');
            const results = await pipeline.exec();

            results.forEach(([err, row], index) => {
                if (err || !row || !row[0]) return;
                const [data, name, timestamp] = row;
                const parsed = parseData(data);
                if (parsed === undefined) return;

                const rawPayload = payloadField ? readDataPath(parsed, payloadField) : parsed;
                const payload = rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
                    ? rawPayload : {};
                // Pre-serialize each top-level key once. Payloads can carry
                // large nested arrays; comparing them by re-stringifying inside
                // the diff loop is what made this slow.
                const keyStrings = {};
                for (const key of Object.keys(payload)) {
                    keyStrings[key] = JSON.stringify(payload[key]);
                }
                matched.push({
                    jobId: batch[index],
                    topic: readJobField(topicField, data, parsed, name) || 'unknown',
                    entityId: readJobField(entityField, data, parsed, name),
                    // Shopify-style envelopes record when the webhook arrived;
                    // otherwise use when the job was added.
                    receivedAt: asDate(parsed.receivedAt) || asDate(timestamp),
                    updatedAt: orderByPath ? asDate(readDataPath(parsed, orderByPath)) : null,
                    payload,
                    keyStrings,
                });
            });
        }

        const target = matched.length && matched[0].entityId !== null ? String(matched[0].entityId) : null;

        if (matched.length === 0) {
            return {
                queue: queueName, entityId: target, matched: 0, events: [], fieldChangeFrequency: [],
                requested: ids.length, fetched, budgetHit, profile,
            };
        }

        const {
            events, fieldChangeFrequency, nestedChangeFrequency, significantTransitions, churnTransitions,
        } = diffPayloadEvents(matched, significantFields, noiseKeys);

        const transitions = matched.length - 1;
        // Comparisons where anything at all changed. The headline when the
        // profile names no significant fields.
        const changedTransitions = events.slice(1).filter((e) => e.changedFields.length > 0).length;

        return {
            queue: queueName,
            entityId: target,
            matched: matched.length,
            transitions,
            changedTransitions,
            significantFields: [...significantFields],
            // Headline: how many event-to-event changes touched a field that
            // actually matters. 0 means the flood is safe to collapse.
            significantTransitions,
            // Transitions where a significant field changed but only in
            // noise sub-keys (e.g. shipping progress, not an order edit).
            churnTransitions,
            noiseTransitions: transitions - significantTransitions - churnTransitions,
            fieldChangeFrequency,
            nestedChangeFrequency,
            // If we couldn't fetch every requested job in the budget, the diff
            // is over the jobs we did read — a representative sample.
            requested: ids.length,
            fetched,
            partial: budgetHit || matched.length < ids.length,
            budgetHit,
            profile,
            events,
        };
    },
};
