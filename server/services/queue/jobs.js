// Reading jobs: id ranges, pipelined hydration, search, cross-queue views and
// exact-id lookup.
import connectionManager from '../ConnectionManager.js';
import { queueKey, stateSuffix, isZsetState, parseJobHash, resolvePrefix, DEFAULT_PREFIX } from './keys.js';

// Upper bound on how many job hashes we hydrate for list-backed states
// (waiting/active/paused), where Redis gives us no score to sort on.
const MAX_HYDRATE = 1000;

export const jobMethods = {
    // Fetch many job hashes with pipelines instead of one round trip per job.
    async hydrateJobs(redis, refs, { includeQueueName = false, prefix = DEFAULT_PREFIX } = {}) {
        if (refs.length === 0) return [];

        const jobs = [];
        const batchSize = 500;

        for (let offset = 0; offset < refs.length; offset += batchSize) {
            const batch = refs.slice(offset, offset + batchSize);
            const pipeline = redis.pipeline();
            for (const ref of batch) {
                pipeline.hgetall(queueKey(ref.queueName, ref.id, prefix));
            }
            const results = await pipeline.exec();

            results.forEach(([err, hash], index) => {
                if (err) return;
                const ref = batch[index];
                const job = parseJobHash(ref.id, hash, includeQueueName ? ref.queueName : null);
                if (job) jobs.push(job);
            });
        }

        return jobs;
    },

    // Newest-first job ids for a state, without loading the job payloads.
    // Sorted-set states are read with ZREVRANGE; list states are already
    // newest-first at the head (BullMQ LPUSHes new jobs).
    async fetchIdRange(redis, queueName, state, start, end, prefix = DEFAULT_PREFIX) {
        if (end < start) return [];

        if (isZsetState(state)) {
            return redis.zrevrange(queueKey(queueName, state, prefix), start, end);
        }

        // "waiting" spans the wait list plus the paused list (BullMQ counts both).
        if (state === 'waiting') {
            const waitKey = queueKey(queueName, 'wait', prefix);
            const pausedKey = queueKey(queueName, 'paused', prefix);
            const lengths = await redis.pipeline().llen(waitKey).llen(pausedKey).exec();
            const waitLen = Number(lengths[0]?.[1]) || 0;
            const pausedLen = Number(lengths[1]?.[1]) || 0;

            const ids = [];
            if (start < waitLen) {
                ids.push(...await redis.lrange(waitKey, start, Math.min(end, waitLen - 1)));
            }
            const remaining = end - start + 1 - ids.length;
            if (remaining > 0 && pausedLen > 0) {
                const pausedStart = Math.max(0, start - waitLen);
                ids.push(...await redis.lrange(pausedKey, pausedStart, pausedStart + remaining - 1));
            }
            return ids;
        }

        return redis.lrange(queueKey(queueName, stateSuffix(state), prefix), start, end);
    },

    async getJobs(connectionId, queueName, config, state, start, end, search = '') {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);

        // Plain pagination: two round trips (id range + pipelined HGETALL),
        // independent of how many jobs the queue holds.
        if (!search || search.trim() === '') {
            const ids = await this.fetchIdRange(redis, queueName, state, start, end, prefix);
            if (ids.length === 0) return [];
            return this.hydrateJobs(redis, ids.map(id => ({ queueName, id })), { prefix });
        }

        // Search: walk newest-first in batches, hydrating each batch with one
        // pipeline. Bounded by scanLimit so a huge queue can't stall the request.
        const searchLower = search.trim().toLowerCase();
        const matches = [];
        const batchSize = 200;
        const scanLimit = 5000;
        // Hard time budget: on a queue with tens of thousands of large jobs a full
        // scan can outlive the request, so return partial results instead.
        const deadline = Date.now() + 10000;
        let scanned = 0;

        while (matches.length <= end && scanned < scanLimit && Date.now() < deadline) {
            const ids = await this.fetchIdRange(
                redis,
                queueName,
                state,
                scanned,
                Math.min(scanned + batchSize, scanLimit) - 1,
                prefix
            );
            if (ids.length === 0) break;
            scanned += ids.length;

            const jobs = await this.hydrateJobs(redis, ids.map(id => ({ queueName, id })), { prefix });

            for (const job of jobs) {
                if (String(job.id).toLowerCase().includes(searchLower)) {
                    matches.push(job);
                    continue;
                }

                const haystack = JSON.stringify({
                    name: job.name,
                    data: job.data,
                    returnvalue: job.returnvalue,
                    failedReason: job.failedReason,
                }).toLowerCase();

                if (haystack.includes(searchLower)) {
                    matches.push(job);
                }
            }
        }

        // 'start'/'end' index into the matched list, not the raw queue.
        return matches.slice(start, end + 1);
    },

    // Aggregate jobs of a given state across every queue in a connection.
    // Returns newest-first, capped at `limit` jobs, each tagged with its queueName.
    async getJobsByStateAcrossQueues(connectionId, config, state, limit = 100) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const queueNames = await this.listQueues(connectionId, config);
        if (queueNames.length === 0) return [];

        // One pipeline tells us which queues actually hold jobs in this state,
        // so we never touch the (potentially thousands of) empty ones.
        const counts = await this.getQueueCountsBulk(connectionId, config, queueNames);
        const candidates = queueNames.filter(name => (counts[name]?.[state] || 0) > 0);
        if (candidates.length === 0) return [];

        // Sorted-set states carry a timestamp score, so we can merge across
        // queues and hydrate only the `limit` newest jobs overall.
        if (isZsetState(state)) {
            const pipeline = redis.pipeline();
            for (const name of candidates) {
                pipeline.zrevrange(queueKey(name, state, prefix), 0, limit - 1, 'WITHSCORES');
            }
            const results = await pipeline.exec();

            const refs = [];
            results.forEach(([err, flat], index) => {
                if (err || !flat) return;
                const queueName = candidates[index];
                for (let i = 0; i < flat.length; i += 2) {
                    refs.push({ queueName, id: flat[i], score: Number(flat[i + 1]) || 0 });
                }
            });

            refs.sort((a, b) => b.score - a.score);

            const jobs = await this.hydrateJobs(redis, refs.slice(0, limit), { includeQueueName: true, prefix });
            return jobs.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        }

        // List-backed states (waiting/active) have no score to merge on, so take
        // the newest ids from each queue round-robin and cap the hydration.
        const pipeline = redis.pipeline();
        const keyOwners = [];
        for (const name of candidates) {
            const suffixes = state === 'waiting' ? ['wait', 'paused'] : [stateSuffix(state)];
            for (const suffix of suffixes) {
                pipeline.lrange(queueKey(name, suffix, prefix), 0, limit - 1);
                keyOwners.push(name);
            }
        }
        const results = await pipeline.exec();

        const perQueue = new Map();
        results.forEach(([err, ids], index) => {
            if (err || !ids || ids.length === 0) return;
            const queueName = keyOwners[index];
            const existing = perQueue.get(queueName) || [];
            perQueue.set(queueName, existing.concat(ids));
        });

        const cap = Math.min(MAX_HYDRATE, Math.max(limit, 200) * 3);
        const buckets = [...perQueue.entries()];
        const refs = [];
        for (let depth = 0; refs.length < cap; depth++) {
            let advanced = false;
            for (const [queueName, ids] of buckets) {
                if (depth >= ids.length) continue;
                refs.push({ queueName, id: ids[depth] });
                advanced = true;
                if (refs.length >= cap) break;
            }
            if (!advanced) break;
        }

        const jobs = await this.hydrateJobs(redis, refs, { includeQueueName: true, prefix });
        jobs.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        return jobs.slice(0, limit);
    },

    // --- job lookup --------------------------------------------------------

    // Find a job by exact id without scanning any state list. A job's hash lives
    // at <prefix>:<queue>:<id>, so one pipeline of EXISTS across every queue locates
    // it immediately — unlike search, this cost is independent of queue size.
    async findJobById(connectionId, config, jobId) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const prefix = resolvePrefix(config);
        const queueNames = await this.listQueues(connectionId, config);
        if (queueNames.length === 0) return { jobId, matches: [] };

        const pipeline = redis.pipeline();
        for (const name of queueNames) {
            pipeline.exists(queueKey(name, jobId, prefix));
        }
        const results = await pipeline.exec();

        const hits = queueNames.filter((_, index) => {
            const entry = results[index];
            return entry && !entry[0] && Number(entry[1]) === 1;
        });

        // Hydrate each hit and ask BullMQ which state it is currently in.
        const matches = [];
        for (const queueName of hits) {
            try {
                const queue = await this.getQueue(connectionId, queueName, config);
                const job = await queue.getJob(jobId);
                if (!job) continue;

                const state = await job.getState();
                matches.push({
                    queueName,
                    state,
                    id: job.id,
                    name: job.name,
                    data: job.data,
                    opts: job.opts,
                    progress: job.progress,
                    returnvalue: job.returnvalue,
                    attemptsMade: job.attemptsMade,
                    failedReason: job.failedReason || null,
                    stacktrace: job.stacktrace || [],
                    timestamp: job.timestamp,
                    processedOn: job.processedOn || null,
                    finishedOn: job.finishedOn || null,
                    delay: job.delay || 0,
                });
            } catch (error) {
                matches.push({ queueName, state: 'unknown', id: jobId, error: error.message });
            }
        }

        return { jobId, searchedQueues: queueNames.length, matches };
    },
};
