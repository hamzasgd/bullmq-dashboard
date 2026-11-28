import db from '../config/database.js';
import connectionManager from './ConnectionManager.js';
import { queueKey, resolvePrefix } from './queue/keys.js';
import { normalizeProfile } from './queue/profiles.js';
import { normalizeFailureReason } from './queue/failureReason.js';
import {
    parseHistoryEvents, foldEvents, pickFields, parseData, nextStreamId, compareStreamIds,
    normalizeCountField, jsonPathFor, NAME_FIELD, MAX_HISTORY_DAYS,
} from './queue/historyEvents.js';

// Saved job history. For each queue that has it turned on (historyDays > 0 in
// the queue profile) the recorder reads the queue's BullMQ events stream and
// keeps one row per job in SQLite, with the payload fields picked for that
// queue. Redis may remove the job; the row stays until it is older than the
// queue's history days.
//
// A job's data lives only in its Redis hash, and a queue may delete that hash
// the moment the job completes. So the recorder does not poll: per connection
// it keeps one extra Redis client blocked on XREAD and reads a job's hash as
// soon as its "added" event arrives. A job that is added, run and removed
// faster than that one read is still counted, but without its fields.
//
// It only ever READS the user's Redis (XREAD, XRANGE, HMGET, EXISTS), so it
// also runs on read-only connections. See queue/historyEvents.js for the rules.

const TICK_MS = 15000;           // housekeeping: gaps, stale rows, pruning
const BLOCK_MS = 2000;           // how long one XREAD waits before it re-checks the settings
const RETRY_MS = 5000;
const BATCH = 1000;              // stream entries per read
const MAX_BATCHES_PER_TICK = 5;  // per queue, so one busy queue cannot starve the rest
const OPEN_RECHECK_MS = 10 * 60 * 1000;
const OPEN_CHECK_LIMIT = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
// A hard ceiling per queue, whatever the days say, so the file cannot grow forever.
export const MAX_ROWS_PER_QUEUE = Number(process.env.JOB_HISTORY_MAX_ROWS) || 200000;
const TOP_VALUES = 50;

const fail = (status, message) => Object.assign(new Error(message), { status });

const cursorGet = db.prepare('SELECT * FROM job_history_cursors WHERE connection_id = ? AND queue_name = ?');
const cursorPut = db.prepare(`
    INSERT INTO job_history_cursors (connection_id, queue_name, last_id, started_at, gap_at, last_error, updated_at)
    VALUES (@connection_id, @queue_name, @last_id, @started_at, @gap_at, @last_error, @updated_at)
    ON CONFLICT (connection_id, queue_name) DO UPDATE SET
        last_id = excluded.last_id, gap_at = excluded.gap_at,
        last_error = excluded.last_error, updated_at = excluded.updated_at
`);
const cursorError = db.prepare(`
    UPDATE job_history_cursors SET last_error = ?, updated_at = ? WHERE connection_id = ? AND queue_name = ?
`);
const rowGet = db.prepare('SELECT id, fields FROM job_history WHERE connection_id = ? AND queue_name = ? AND job_id = ?');
const rowInsert = db.prepare(`
    INSERT INTO job_history (connection_id, queue_name, job_id, name, fields, status, seen_at,
                             added_at, started_at, finished_at, attempts, reason, checked_at)
    VALUES (@connection_id, @queue_name, @job_id, @name, @fields, @status, @seen_at,
            @added_at, @started_at, @finished_at, @attempts, @reason, NULL)
    ON CONFLICT (connection_id, queue_name, job_id) DO UPDATE SET
        name = excluded.name, fields = excluded.fields, status = excluded.status, seen_at = excluded.seen_at,
        added_at = excluded.added_at, started_at = excluded.started_at, finished_at = excluded.finished_at,
        attempts = excluded.attempts, reason = excluded.reason, checked_at = NULL
`);
const rowUpdate = db.prepare(`
    UPDATE job_history SET
        status = COALESCE(@status, status),
        started_at = COALESCE(@started_at, started_at),
        finished_at = CASE WHEN @status IS NULL THEN finished_at ELSE @finished_at END,
        reason = CASE WHEN @status IS NULL THEN reason ELSE @reason END,
        attempts = attempts + @attempts,
        checked_at = NULL
    WHERE id = @id
`);

const rowFields = db.prepare('UPDATE job_history SET fields = ?, name = COALESCE(name, ?) WHERE id = ?');

class JobHistory {
    constructor() {
        this.timer = null;
        this.running = false;
        // connection id -> { client, stopped } for the live readers.
        this.followers = new Map();
    }

    start() {
        if (this.timer) return;
        const pass = () => {
            this.ensureFollowers();
            this.tick().catch(() => {});
        };
        this.timer = setInterval(pass, TICK_MS);
        this.timer.unref?.();
        setTimeout(pass, 1000).unref?.();
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        for (const follower of this.followers.values()) {
            follower.stopped = true;
            follower.client?.disconnect();
        }
        this.followers.clear();
    }

    // One live reader per connection that has a queue with history on.
    ensureFollowers() {
        const wanted = new Set(this.enabledQueues().map((t) => t.connection.id));
        for (const id of wanted) {
            if (this.followers.has(id)) continue;
            const follower = { client: null, stopped: false };
            this.followers.set(id, follower);
            this.follow(id, follower).catch(() => {}).finally(() => {
                if (this.followers.get(id) === follower) this.followers.delete(id);
            });
        }
    }

    // Block on the events streams of every enabled queue of one connection and
    // save what arrives. Ends when no queue of the connection has history on.
    async follow(connectionId, follower) {
        const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
        while (!follower.stopped) {
            const targets = this.enabledQueues().filter((t) => t.connection.id === connectionId);
            if (targets.length === 0) break;
            try {
                const connection = targets[0].connection;
                const redis = await connectionManager.getConnection(connectionId, connection);
                if (!follower.client) {
                    // XREAD BLOCK ties up a client, so it gets its own.
                    follower.client = redis.duplicate();
                    follower.client.on('error', () => {});
                }
                const prefix = resolvePrefix(connection);
                const keys = targets.map((t) => queueKey(t.queueName, 'events', prefix));
                const cursors = targets.map((t) => cursorGet.get(connectionId, t.queueName));
                const ids = cursors.map((c) => c?.last_id || '0-0');
                if (!follower.checkedGaps) {
                    // After a stop, Redis may have dropped events we never read.
                    for (let i = 0; i < targets.length; i += 1) {
                        if (!cursors[i] || cursors[i].last_id === '0-0') continue;
                        const oldest = await redis.xrange(keys[i], '-', '+', 'COUNT', 1);
                        if (oldest.length && compareStreamIds(oldest[0][0], cursors[i].last_id) > 0) {
                            cursors[i] = { ...cursors[i], gap_at: Date.now() };
                        }
                    }
                    follower.checkedGaps = true;
                }
                const result = await follower.client.xread('COUNT', BATCH, 'BLOCK', BLOCK_MS, 'STREAMS', ...keys, ...ids);
                if (follower.stopped) break;
                const now = Date.now();
                // Read the jobs of every queue at the same time. One after the
                // other would cost one round trip per queue, and on a remote
                // Redis the later queues' jobs would be gone before their turn.
                const batches = (result || [])
                    .map(([key, entries]) => ({ i: keys.indexOf(key), entries }))
                    .filter((b) => b.i >= 0 && b.entries.length > 0);
                await Promise.all(batches.map((b) => this.saveEvents(
                    redis, connectionId, targets[b.i].queueName, prefix, targets[b.i].profile, parseHistoryEvents(b.entries),
                )));
                for (const { i, entries } of batches) {
                    cursorPut.run({ connection_id: connectionId, queue_name: targets[i].queueName,
                        last_id: entries[entries.length - 1][0], started_at: cursors[i]?.started_at ?? now,
                        gap_at: cursors[i]?.gap_at ?? null, last_error: null, updated_at: now });
                }
                // Queues with nothing new still get a fresh "last read" time.
                targets.forEach((t, i) => {
                    if ((result || []).some(([key]) => key === keys[i])) return;
                    cursorPut.run({ connection_id: connectionId, queue_name: t.queueName, last_id: ids[i],
                        started_at: cursors[i]?.started_at ?? now, gap_at: cursors[i]?.gap_at ?? null,
                        last_error: null, updated_at: now });
                });
            } catch (error) {
                if (follower.stopped) break;
                for (const t of targets) {
                    cursorError.run(String(error.message).slice(0, 300), Date.now(), connectionId, t.queueName);
                }
                follower.client?.disconnect();
                follower.client = null;
                await pause(RETRY_MS);
            }
        }
        follower.client?.disconnect();
        follower.client = null;
    }

    // Queues with history turned on: [{ connection, queueName, profile }].
    enabledQueues() {
        const rows = db.prepare(`
            SELECT p.queue_name, p.profile, c.* FROM queue_profiles p
            JOIN connections c ON c.id = p.connection_id
        `).all();
        const out = [];
        for (const row of rows) {
            let stored = null;
            try { stored = JSON.parse(row.profile); } catch { continue; }
            const { profile } = normalizeProfile(stored);
            if (!profile || profile.historyDays <= 0) continue;
            const { queue_name: queueName, profile: _p, ...connection } = row;
            out.push({ connection, queueName, profile });
        }
        return out;
    }

    // One pass over every queue with history on. Never throws.
    async tick(now = Date.now()) {
        if (this.running) return;
        this.running = true;
        try {
            for (const target of this.enabledQueues()) {
                try {
                    // A live reader already saves this connection's events;
                    // reading them here too would count them twice.
                    const live = this.followers.has(target.connection.id);
                    await this.collectQueue(target.connection, target.queueName, target.profile, now, { readEvents: !live });
                } catch (error) {
                    cursorError.run(String(error.message).slice(0, 300), now, target.connection.id, target.queueName);
                }
                this.prune(target.connection.id, target.queueName, target.profile.historyDays, now);
            }
            // Rows of queues whose history was turned off stay until someone
            // deletes them, but never past the longest setting.
            db.prepare('DELETE FROM job_history WHERE seen_at < ?').run(now - MAX_HISTORY_DAYS * DAY_MS);
        } finally {
            this.running = false;
        }
    }

    // Read what is new in one queue's events stream and save it, then do the
    // housekeeping (dropped events, stale open rows). With readEvents false
    // only the housekeeping runs. Returns { read, jobs } for tests and logs.
    async collectQueue(connection, queueName, profile, now = Date.now(), { readEvents = true } = {}) {
        const redis = await connectionManager.getConnection(connection.id, connection);
        const prefix = resolvePrefix(connection);
        const streamKey = queueKey(queueName, 'events', prefix);

        let cursor = cursorGet.get(connection.id, queueName);
        if (!cursor) {
            // First run: start at the oldest event Redis still has, so the
            // jobs already in the stream show up at once.
            cursor = { connection_id: connection.id, queue_name: queueName, last_id: '0-0', started_at: now, gap_at: null };
        }
        let lastId = cursor.last_id;
        let gapAt = cursor.gap_at;

        // The stream is capped. If its oldest entry is newer than where we
        // stopped, events were dropped while the recorder was not reading.
        if (lastId !== '0-0') {
            const oldest = await redis.xrange(streamKey, '-', '+', 'COUNT', 1);
            if (oldest.length && compareStreamIds(oldest[0][0], lastId) > 0) gapAt = now;
        }

        let read = 0;
        let jobs = 0;
        if (!readEvents) {
            if (gapAt !== cursor.gap_at && cursorGet.get(connection.id, queueName)) {
                db.prepare('UPDATE job_history_cursors SET gap_at = ? WHERE connection_id = ? AND queue_name = ?')
                    .run(gapAt, connection.id, queueName);
            }
            await this.recheckOpen(redis, connection.id, queueName, prefix, now);
            return { read, jobs };
        }
        for (let i = 0; i < MAX_BATCHES_PER_TICK; i += 1) {
            const entries = await redis.xrange(streamKey, nextStreamId(lastId), '+', 'COUNT', BATCH);
            if (entries.length === 0) break;
            read += entries.length;
            jobs += await this.saveEvents(redis, connection.id, queueName, prefix, profile, parseHistoryEvents(entries));
            lastId = entries[entries.length - 1][0];
            cursorPut.run({ connection_id: connection.id, queue_name: queueName, last_id: lastId,
                started_at: cursor.started_at, gap_at: gapAt, last_error: null, updated_at: now });
            if (entries.length < BATCH) break;
        }
        if (read === 0) {
            cursorPut.run({ connection_id: connection.id, queue_name: queueName, last_id: lastId,
                started_at: cursor.started_at, gap_at: gapAt, last_error: null, updated_at: now });
        }

        await this.recheckOpen(redis, connection.id, queueName, prefix, now);
        return { read, jobs };
    }

    async saveEvents(redis, connectionId, queueName, prefix, profile, events) {
        const changes = foldEvents(events);
        if (changes.length === 0) return 0;
        // Error text often carries an e-mail address or an id. Save the same
        // cleaned form the failure causes list shows, not the raw message.
        for (const change of changes) {
            if (change.reason) change.reason = normalizeFailureReason(change.reason).slice(0, 300);
        }

        // Read the job from Redis when it is new to us, or when the row we
        // have never got its fields. One round trip for the whole batch.
        const existing = new Map();
        const toRead = [];
        for (const change of changes) {
            const row = change.fresh ? undefined : rowGet.get(connectionId, queueName, change.jobId);
            existing.set(change.jobId, row);
            // A failed job stays in Redis, so a row that missed its fields
            // (the job ran faster than we could read it) gets a second chance.
            const retryRead = row && row.fields === null && change.status === 'failed';
            if (change.fresh || !row || retryRead) toRead.push(change.jobId);
        }
        const loaded = new Map();
        if (toRead.length) {
            const pipeline = redis.pipeline();
            for (const jobId of toRead) pipeline.hmget(queueKey(queueName, jobId, prefix), 'data', 'name', 'timestamp');
            const results = await pipeline.exec();
            toRead.forEach((jobId, i) => {
                const [err, values] = results[i] || [];
                if (err || !values) return;
                const [data, name, timestamp] = values;
                // All three empty means the job hash is gone.
                if (data === null && name === null && timestamp === null) return;
                loaded.set(jobId, { data: parseData(data), name, timestamp: Number(timestamp) || null });
            });
        }

        const write = db.transaction(() => {
            for (const change of changes) {
                const row = existing.get(change.jobId);
                if (row) {
                    rowUpdate.run({
                        id: row.id,
                        status: change.status ?? null,
                        started_at: change.startedAt ?? null,
                        finished_at: change.finishedAt ?? null,
                        reason: change.reason ?? null,
                        attempts: change.attempts,
                    });
                    const late = row.fields === null ? loaded.get(change.jobId) : null;
                    if (late) rowFields.run(JSON.stringify(pickFields(late.data, profile.columns)), late.name, row.id);
                    continue;
                }
                const job = loaded.get(change.jobId);
                rowInsert.run({
                    connection_id: connectionId,
                    queue_name: queueName,
                    job_id: change.jobId,
                    name: change.name ?? job?.name ?? null,
                    // NULL = the job was already gone, so its fields are unknown.
                    fields: job ? JSON.stringify(pickFields(job.data, profile.columns)) : null,
                    status: change.status || 'waiting',
                    seen_at: change.addedAt ?? job?.timestamp ?? change.firstAt,
                    added_at: change.addedAt ?? job?.timestamp ?? null,
                    started_at: change.startedAt ?? null,
                    finished_at: change.finishedAt ?? null,
                    attempts: change.attempts,
                    reason: change.reason ?? null,
                });
            }
        });
        write();
        return changes.length;
    }

    // A row can stay "waiting" or "active" for ever if its last event was
    // dropped. Ask Redis whether such jobs still exist; the ones that do not
    // finished and were removed while nobody was reading.
    async recheckOpen(redis, connectionId, queueName, prefix, now) {
        const rows = db.prepare(`
            SELECT id, job_id FROM job_history
            WHERE connection_id = ? AND queue_name = ? AND status IN ('waiting', 'active')
              AND seen_at < ? AND (checked_at IS NULL OR checked_at < ?)
            ORDER BY seen_at LIMIT ?
        `).all(connectionId, queueName, now - OPEN_RECHECK_MS, now - OPEN_RECHECK_MS, OPEN_CHECK_LIMIT);
        if (rows.length === 0) return 0;
        const pipeline = redis.pipeline();
        for (const row of rows) pipeline.exists(queueKey(queueName, row.job_id, prefix));
        const results = await pipeline.exec();
        const markGone = db.prepare("UPDATE job_history SET status = 'gone', checked_at = ? WHERE id = ?");
        const markChecked = db.prepare('UPDATE job_history SET checked_at = ? WHERE id = ?');
        let gone = 0;
        db.transaction(() => {
            rows.forEach((row, i) => {
                const [err, exists] = results[i] || [];
                if (err) return;
                if (exists) markChecked.run(now, row.id);
                else { markGone.run(now, row.id); gone += 1; }
            });
        })();
        return gone;
    }

    prune(connectionId, queueName, days, now = Date.now()) {
        db.prepare('DELETE FROM job_history WHERE connection_id = ? AND queue_name = ? AND seen_at < ?')
            .run(connectionId, queueName, now - days * DAY_MS);
        const edge = db.prepare(`
            SELECT id FROM job_history WHERE connection_id = ? AND queue_name = ?
            ORDER BY id DESC LIMIT 1 OFFSET ?
        `).get(connectionId, queueName, MAX_ROWS_PER_QUEUE);
        if (edge) {
            db.prepare('DELETE FROM job_history WHERE connection_id = ? AND queue_name = ? AND id <= ?')
                .run(connectionId, queueName, edge.id);
        }
    }

    // --- reads for the API -------------------------------------------------------

    status(connectionId, queueName) {
        const cursor = cursorGet.get(connectionId, queueName);
        const totals = db.prepare(`
            SELECT COUNT(*) AS rows, MIN(seen_at) AS oldest, SUM(fields IS NULL) AS unread
            FROM job_history WHERE connection_id = ? AND queue_name = ?
        `).get(connectionId, queueName);
        return {
            startedAt: cursor?.started_at ?? null,
            updatedAt: cursor?.updated_at ?? null,
            gapAt: cursor?.gap_at ?? null,
            lastError: cursor?.last_error ?? null,
            savedJobs: totals.rows,
            oldestAt: totals.oldest ?? null,
            // Jobs that were removed from Redis before their fields could be read.
            unreadJobs: totals.unread || 0,
            maxRows: MAX_ROWS_PER_QUEUE,
        };
    }

    // Jobs counted by one field's values, biggest first.
    breakdown(connectionId, queueName, field, { since, until = Date.now() } = {}) {
        const by = normalizeCountField(field);
        if (!by) throw fail(400, 'field must be @name or a field path');
        const valueSql = by === NAME_FIELD ? 'name' : 'json_extract(fields, ?)';
        const valueArgs = by === NAME_FIELD ? [] : [jsonPathFor(by)];
        const where = 'connection_id = ? AND queue_name = ? AND seen_at >= ? AND seen_at <= ?';
        const args = [connectionId, queueName, since, until];

        const rows = db.prepare(`
            SELECT ${valueSql} AS value,
                   COUNT(*) AS total,
                   SUM(status = 'completed') AS completed,
                   SUM(status = 'failed') AS failed,
                   SUM(status IN ('waiting', 'active')) AS open,
                   SUM(status = 'gone') AS gone,
                   AVG(CASE WHEN status = 'completed' AND started_at IS NOT NULL THEN finished_at - started_at END) AS avgRunMs,
                   MAX(seen_at) AS lastSeenAt
            FROM job_history WHERE ${where}
            GROUP BY value ORDER BY total DESC, value LIMIT ?
        `).all(...valueArgs, ...args, TOP_VALUES + 1);

        const totals = db.prepare(`
            SELECT COUNT(*) AS total, SUM(status = 'completed') AS completed, SUM(status = 'failed') AS failed,
                   SUM(status IN ('waiting', 'active')) AS open, SUM(status = 'gone') AS gone,
                   SUM(fields IS NULL) AS unread, COUNT(DISTINCT ${valueSql}) AS distinctValues
            FROM job_history WHERE ${where}
        `).get(...valueArgs, ...args);

        const clean = (r) => ({
            value: r.value === null || r.value === undefined ? null : String(r.value),
            total: r.total,
            completed: r.completed || 0,
            failed: r.failed || 0,
            open: r.open || 0,
            gone: r.gone || 0,
            avgRunMs: r.avgRunMs === null ? null : Math.round(r.avgRunMs),
            lastSeenAt: r.lastSeenAt,
        });
        return {
            field: by,
            since,
            until,
            rows: rows.slice(0, TOP_VALUES).map(clean),
            // More values exist than are listed.
            truncated: rows.length > TOP_VALUES,
            totals: {
                total: totals.total,
                completed: totals.completed || 0,
                failed: totals.failed || 0,
                open: totals.open || 0,
                gone: totals.gone || 0,
                unread: totals.unread || 0,
                distinctValues: totals.distinctValues || 0,
            },
        };
    }

    // Saved job rows, newest first. `value: null` with hasValue lists the jobs with no value.
    listJobs(connectionId, queueName, { field, value, hasValue = false, status, since = 0, limit = 50 } = {}) {
        const where = ['connection_id = ?', 'queue_name = ?', 'seen_at >= ?'];
        const args = [connectionId, queueName, since];
        if (hasValue) {
            const by = normalizeCountField(field);
            if (!by) throw fail(400, 'field must be @name or a field path');
            const valueSql = by === NAME_FIELD ? 'name' : 'json_extract(fields, ?)';
            if (by !== NAME_FIELD) args.push(jsonPathFor(by));
            if (value === null) {
                where.push(`${valueSql} IS NULL`);
            } else {
                where.push(`CAST(${valueSql} AS TEXT) = ?`);
                args.push(String(value));
            }
        }
        if (status) {
            if (status === 'open') where.push("status IN ('waiting', 'active')");
            else { where.push('status = ?'); args.push(status); }
        }
        const rows = db.prepare(`
            SELECT job_id, name, fields, status, seen_at, added_at, started_at, finished_at, attempts, reason
            FROM job_history WHERE ${where.join(' AND ')} ORDER BY seen_at DESC, id DESC LIMIT ?
        `).all(...args, Math.min(Math.max(Number(limit) || 50, 1), 200));
        return rows.map((r) => ({
            jobId: r.job_id,
            name: r.name,
            fields: r.fields === null ? null : JSON.parse(r.fields),
            status: r.status,
            seenAt: r.seen_at,
            addedAt: r.added_at,
            startedAt: r.started_at,
            finishedAt: r.finished_at,
            attempts: r.attempts,
            reason: r.reason,
        }));
    }

    // Forget everything saved for one queue. Returns how many job rows went.
    // The reading position is kept, so old events are not read in again.
    clear(connectionId, queueName, now = Date.now()) {
        const result = db.prepare('DELETE FROM job_history WHERE connection_id = ? AND queue_name = ?')
            .run(connectionId, queueName);
        db.prepare(`
            UPDATE job_history_cursors SET started_at = ?, gap_at = NULL, last_error = NULL
            WHERE connection_id = ? AND queue_name = ?
        `).run(now, connectionId, queueName);
        return result.changes;
    }
}

export { JobHistory };
export default new JobHistory();
