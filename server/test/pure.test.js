// Unit tests for the pure QueueManager helpers. No Redis, no database.
// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    queueKey, stateSuffix, isZsetState, parseJobHash,
    resolvePrefix, validatePrefix, escapeGlob, parseLibraryVersion,
} from '../services/queue/keys.js';
import { percentile, summarize, analyzeEventSample, recentWaitWindow } from '../services/queue/stats.js';
import { readDataPath, previewValue, nestedDiff, readJobField, parseJobData } from '../services/queue/payload.js';
import { normalizeProfile, presetProfile, detectPreset, PRESETS } from '../services/queue/profiles.js';
import { groupMetaKeys } from '../services/queue/prefixDetect.js';
import { createHash } from 'node:crypto';
import { retryAdvice, latestStack, attemptUse, RETRY_TEXT } from '../services/queue/retryAdvice.js';
import { retryBadge, retryConfirm, unlikelyShare } from '../../src/utils/retryAdvice.js';
import { previewFacts, approvalWarning, resultText, statusBadge, STATUS_LABEL } from '../../src/utils/approvals.js';
import { normalizeNote, findNote, adviceWithNote, NOTE_ACTIONS } from '../services/queue/knownCause.js';
import { NOTE_ACTION_OPTIONS, noteScope, noteForm, notesNotSeen, patternMatches, noteBadgeClass } from '../../src/utils/knownCause.js';
import { normalizeFailureReason } from '../services/queue/failureReason.js';
import { groupDuplicates, diffPayloadEvents } from '../services/queue/webhookAnalysis.js';
import { parseClientList, parseRedisInfo } from '../services/queue/redisInfoParse.js';
import { classifyQueue, applyHistory, summarizeThroughput, estimateConcurrency, detectBlocked } from '../services/queue/throughputState.js';
import { formatDuration, formatRate, buildRows, buildVerdict, attentionScore, sparkPoints, pipeHeight, pipeFill } from '../../src/utils/board.js';
import { evaluateSlo, shouldNotify, normalizeSloRule, queueMatcher } from '../services/metrics/slo.js';
import { formatMetrics, escapeLabelValue } from '../services/metrics/prometheus.js';
import { classifyActiveJob, classifyScheduler, classifyDedupKey, countDroppedAdds, bucketFailures, matchesFilter, blockedFinding, humanDuration } from '../services/queue/debugAnalysis.js';
import { parseStreamEntries, parseJobKey, buildAttempts, buildTimeline, copyableOpts, stackMessage } from '../services/queue/inspect.js';

test('keys: BullMQ key layout and state mapping', () => {
    assert.equal(queueKey('orders', 'wait'), 'bull:orders:wait');
    assert.equal(queueKey('a:b', '42'), 'bull:a:b:42');
    assert.equal(stateSuffix('waiting'), 'wait');
    assert.equal(stateSuffix('failed'), 'failed');
    assert.equal(isZsetState('failed'), true);
    assert.equal(isZsetState('waiting'), false);
    assert.equal(isZsetState('active'), false);
});

test('parseJobHash: parses JSON fields, numbers and the atm alias', () => {
    assert.equal(parseJobHash('1', {}), null);
    assert.equal(parseJobHash('1', null), null);

    const job = parseJobHash('7', {
        name: 'order',
        data: '{"a":1}',
        progress: '',
        returnvalue: 'not json',
        atm: '3',
        timestamp: '1700000000000',
        delay: 'x',
    }, 'orders');
    assert.deepEqual(job.data, { a: 1 });
    assert.equal(job.progress, 0);
    assert.equal(job.returnvalue, 'not json');
    assert.equal(job.attemptsMade, 3);
    assert.equal(job.timestamp, 1700000000000);
    assert.equal(job.finishedOn, null);
    assert.equal(job.delay, 0);
    assert.equal(job.queueName, 'orders');
    assert.equal('queueName' in parseJobHash('7', { name: 'x' }), false);
});

test('percentile / summarize', () => {
    assert.equal(percentile([], 50), null);
    assert.equal(percentile([1, 2, 3, 4], 50), 2);
    assert.equal(percentile([1, 2, 3, 4], 95), 4);
    assert.equal(percentile([5], 1), 5);
    assert.deepEqual(summarize([]), { samples: 0, avgMs: null, p50Ms: null, p95Ms: null, minMs: null, maxMs: null });
    assert.deepEqual(summarize([30, 10, 20]), { samples: 3, avgMs: 20, p50Ms: 20, p95Ms: 30, minMs: 10, maxMs: 30 });
});

// Build stream entries newest-first, as XREVRANGE returns them.
const ev = (ts, event, jobId) => [`${ts}-0`, ['event', event, 'jobId', jobId]];

test('analyzeEventSample: counts, durations, waits and rate over the requested window', () => {
    const now = 10 * 60000;
    const entries = [
        ev(now - 1000, 'completed', 'a'),
        ev(now - 3000, 'active', 'a'),
        ev(now - 4000, 'added', 'a'),
        ev(now - 5000, 'failed', 'b'),
        ev(now - 9000, 'active', 'b'),
        ev(now - 20000, 'added', 'c'),
    ];
    const r = analyzeEventSample(entries, ev(0, 'added', 'old'), {
        windowMs: 5 * 60000, maxEntries: 100, includeSeries: true, now,
    });
    assert.deepEqual(r.events, { added: 2, completed: 1, failed: 1, stalled: 0, delayed: 0 });
    assert.equal(r.window.truncated, false);
    assert.equal(r.window.effectiveMs, 5 * 60000);
    // 2 processed in 5 minutes.
    assert.equal(r.rate.processedPerMin, 0.4);
    assert.equal(r.rate.netDrainPerMin, 0);
    assert.deepEqual([r.duration.samples, r.duration.minMs, r.duration.maxMs], [2, 2000, 4000]);
    assert.equal(r.duration.source, 'events');
    assert.deepEqual([r.wait.samples, r.wait.avgMs], [1, 1000]);
    assert.equal(r.series.reduce((s, b) => s + b.completed + b.failed, 0), 2);
});

test('analyzeEventSample: a trimmed stream or the COUNT cap shortens the rate window', () => {
    const now = 60 * 60000;
    const entries = [ev(now - 1000, 'completed', 'a'), ev(now - 2000, 'completed', 'b')];

    // Stream only starts 1 minute ago: rate is over 1 minute, not 15.
    const trimmed = analyzeEventSample(entries, ev(now - 60000, 'added', 'a'), {
        windowMs: 15 * 60000, maxEntries: 100, includeSeries: false, now,
    });
    assert.equal(trimmed.window.truncated, true);
    assert.equal(trimmed.window.effectiveMs, 60000);
    assert.equal(trimmed.rate.completedPerMin, 2);
    assert.equal(trimmed.series, undefined);

    // Hit the COUNT cap: window starts at the oldest sampled event (floored at 1s).
    const capped = analyzeEventSample(entries, null, {
        windowMs: 15 * 60000, maxEntries: 2, includeSeries: false, now,
    });
    assert.equal(capped.window.truncated, true);
    assert.equal(capped.window.effectiveMs, 2000);

    // An idle queue still divides by the whole window, so one burst long ago
    // does not read as a high rate.
    const idle = analyzeEventSample([], null, { windowMs: 15 * 60000, maxEntries: 100, includeSeries: false, now });
    assert.equal(idle.rate.processedPerMin, 0);
    assert.equal(idle.duration.source, null);
});

test('readDataPath / previewValue', () => {
    const obj = { payload: { id: 5, nested: { x: null } } };
    assert.equal(readDataPath(obj, 'payload.id'), 5);
    assert.equal(readDataPath(obj, 'payload.nested.x'), null);
    assert.equal(readDataPath(obj, 'payload.missing.deeper'), undefined);
    assert.equal(readDataPath(obj, ''), undefined);

    assert.equal(previewValue(undefined), '(absent)');
    assert.equal(previewValue(null), 'null');
    assert.equal(previewValue([1]), '[1 item]');
    assert.equal(previewValue([1, 2]), '[2 items]');
    assert.equal(previewValue({ a: 1 }), '{object}');
    assert.equal(previewValue('hi'), '"hi"');
    assert.equal(previewValue('x'.repeat(200)).length, 80);
});

test('nestedDiff: arrays matched by id, churn sub-keys flagged as noise', () => {
    const prev = [{ id: 1, quantity: 1, fulfillable_quantity: 1 }, { id: 2, quantity: 1, fulfillable_quantity: 1 }];
    // Same items in a different order, only shipping progress changed.
    const shipped = [{ id: 2, quantity: 1, fulfillable_quantity: 0 }, { id: 1, quantity: 1, fulfillable_quantity: 0 }];
    assert.deepEqual(nestedDiff(prev, shipped, 'line_items'), [
        { path: 'line_items[].fulfillable_quantity', from: '1', to: '0', noise: true, elements: 2 },
    ]);

    // A real edit is not noise.
    const edited = [{ id: 1, quantity: 3, fulfillable_quantity: 1 }, prev[1]];
    const diff = nestedDiff(prev, edited, 'line_items');
    assert.equal(diff.length, 1);
    assert.equal(diff[0].path, 'line_items[].quantity');
    assert.equal(diff[0].noise, false);

    // Added/removed items are structural.
    assert.deepEqual(nestedDiff(prev, [prev[0]], 'line_items'), [
        { path: 'line_items[]', from: '2 item(s)', to: '1 item(s)', noise: false, elements: 1 },
    ]);

    // Objects open one level; scalars have nothing to open.
    assert.deepEqual(nestedDiff({ a: 1, updated_at: 'x' }, { a: 1, updated_at: 'y' }, 'f').map(d => [d.path, d.noise]),
        [['f.updated_at', true]]);
    assert.deepEqual(nestedDiff('paid', 'refunded', 'financial_status'), []);
});

test('normalizeFailureReason groups messages that differ only in ids/numbers', () => {
    const a = normalizeFailureReason('Order 123 failed after 4500ms at https://x.test/a?b=1');
    const b = normalizeFailureReason('Order 987 failed after 12ms at https://y.test/');
    assert.equal(a, b);
    assert.equal(a, 'Order <n> failed after <n>ms at <url>');
    assert.equal(
        normalizeFailureReason('user a.b@c.com uuid 123e4567-e89b-12d3-a456-426614174000 at 2026-01-01T00:00:00.000Z'),
        'user <email> uuid <uuid> at <timestamp>'
    );
    assert.equal(normalizeFailureReason(null), '(no reason recorded)');
    assert.equal(normalizeFailureReason('x'.repeat(1000)).length, 300);
});

test('groupDuplicates: delivery-id duplicates and multi-event entities', () => {
    const rows = [
        { id: '1', state: 'waiting', dedup: 'h1', entity: 'o1', topic: 'orders/updated' },
        { id: '2', state: 'failed', dedup: 'h1', entity: 'o1', topic: 'orders/updated' },
        { id: '3', state: 'waiting', dedup: 'h2', entity: 'o1', topic: 'orders/create' },
        { id: '4', state: 'waiting', dedup: 'h3', entity: 'o2', topic: null },
        { id: '5', state: 'delayed', dedup: null, entity: null, topic: 'orders/updated' },
    ];
    const r = groupDuplicates(rows);
    assert.deepEqual(r.topics, { 'orders/updated': 3, 'orders/create': 1, unknown: 1 });
    assert.equal(r.missingDedupField, 1);
    assert.equal(r.duplicateGroups.length, 1);
    assert.deepEqual(r.duplicateGroups[0], {
        key: 'h1', count: 2, jobIds: ['1', '2'], states: { waiting: 1, failed: 1 }, topics: ['orders/updated'],
    });
    assert.equal(r.multiEventGroups.length, 1);
    assert.deepEqual(r.multiEventGroups[0], {
        key: 'o1', count: 3, jobIds: ['1', '2', '3'], topics: { 'orders/updated': 2, 'orders/create': 1 },
    });
});

const event = (jobId, updatedAt, payload) => ({
    jobId, topic: 'orders/updated', receivedAt: null, updatedAt, payload,
    keyStrings: Object.fromEntries(Object.entries(payload).map(([k, v]) => [k, JSON.stringify(v)])),
});

test('diffPayloadEvents: orders by updated_at and separates churn from real changes', () => {
    const items = (fq, qty = 1) => [{ id: 1, quantity: qty, fulfillable_quantity: fq }];
    const matched = [
        // Deliberately out of order: must be sorted by updated_at.
        event('c', '2026-01-03T00:00:00Z', { financial_status: 'refunded', line_items: items(0), note: 'b' }),
        event('a', '2026-01-01T00:00:00Z', { financial_status: 'paid', line_items: items(1), note: 'a' }),
        event('b', '2026-01-02T00:00:00Z', { financial_status: 'paid', line_items: items(0), note: 'b' }),
        event('d', '2026-01-04T00:00:00Z', { financial_status: 'refunded', line_items: items(0, 2), note: 'b' }),
    ];
    const r = diffPayloadEvents(matched, ['financial_status', 'line_items']);

    assert.deepEqual(r.events.map(e => e.jobId), ['a', 'b', 'c', 'd']);
    assert.equal(r.events[0].changedCount, 0);
    // a -> b: shipping progress only (churn) plus an insignificant note.
    // b -> c: financial_status changed (significant).
    // c -> d: line item quantity changed (significant, not churn).
    assert.equal(r.churnTransitions, 1);
    assert.equal(r.significantTransitions, 2);

    const ab = r.events[1].changedFields;
    assert.equal(ab[0].field, 'line_items');
    assert.equal(ab[0].churnOnly, true);
    assert.equal(ab[1].field, 'note');
    assert.equal(ab[1].significant, false);

    assert.deepEqual(r.fieldChangeFrequency.map(f => [f.field, f.changes]),
        [['line_items', 2], ['note', 1], ['financial_status', 1]]);
    // Real (non-noise) nested changes sort first.
    assert.deepEqual(r.nestedChangeFrequency.map(n => [n.path, n.noise]),
        [['line_items[].quantity', false], ['line_items[].fulfillable_quantity', true]]);
});

test('parseClientList: finds named BullMQ workers and QueueEvents per queue', () => {
    const b64 = (s) => Buffer.from(s).toString('base64');
    const raw = [
        `id=1 addr=10.0.0.1:5000 name=bull:${b64('orders')}:w:worker-1 age=10 idle=2 flags=b cmd=bzpopmin lib-name=ioredis lib-ver=5.3.2`,
        `id=2 addr=10.0.0.2:5000 name=bull:${b64('orders')} age=5 idle=0 flags=N cmd=evalsha`,
        `id=3 addr=10.0.0.3:5000 name=bull:${b64('orders')}:qe age=5 idle=0 flags=N`,
        'id=4 addr=10.0.0.4:5000 name= age=1 idle=1 flags=N cmd=client',
        'id=5 addr=10.0.0.5:5000 name=something-else age=1',
    ].join('\r\n');
    const r = parseClientList(raw);
    assert.equal(r.totalClients, 5);
    assert.deepEqual(Object.keys(r.byQueue), ['orders']);
    const q = r.byQueue.orders;
    assert.equal(q.queueEvents, 1);
    assert.equal(q.workers.length, 2);
    assert.deepEqual(q.workers[0], {
        id: '1', addr: '10.0.0.1:5000', workerName: 'worker-1', ageSeconds: 10, idleSeconds: 2,
        lastCommand: 'bzpopmin', blocked: true, library: 'ioredis 5.3.2',
    });
    assert.equal(q.workers[1].workerName, null);
    assert.equal(q.workers[1].blocked, false);
});

test('parseRedisInfo: extracts the metrics the dashboard shows', () => {
    const info = [
        '# Server', 'redis_version:7.2.4', 'uptime_in_seconds:90061',
        '# Clients', 'connected_clients:12', 'blocked_clients:3',
        '# Memory', 'used_memory:1048576', 'used_memory_human:1.00M', 'mem_fragmentation_ratio:1.25',
        '# Stats', 'instantaneous_ops_per_sec:42',
        '# Keyspace', 'db0:keys=10,expires=0,avg_ttl=0',
        '',
    ].join('\r\n');
    const r = parseRedisInfo(info);
    assert.deepEqual(r.server, { version: '7.2.4', uptime_days: 1, uptime_hours: 1 });
    assert.equal(r.clients.connected_clients, 12);
    assert.equal(r.clients.blocked_clients, 3);
    assert.equal(r.memory.used_memory, 1048576);
    assert.equal(r.memory.used_memory_human, '1.00M');
    assert.equal(r.memory.mem_fragmentation_ratio, 1.25);
    assert.equal(r.stats.instantaneous_ops_per_sec, 42);
    assert.deepEqual(r.keyspace, { db0: 'keys=10,expires=0,avg_ttl=0' });
});

test('keys: custom prefixes', () => {
    assert.equal(queueKey('orders', 'wait', 'myapp'), 'myapp:orders:wait');
    assert.equal(queueKey('orders', 'wait', '{myapp}'), '{myapp}:orders:wait');
    assert.equal(resolvePrefix(null), 'bull');
    assert.equal(resolvePrefix({ key_prefix: null }), 'bull');
    assert.equal(resolvePrefix({ key_prefix: '  ' }), 'bull');
    assert.equal(resolvePrefix({ key_prefix: 'myapp' }), 'myapp');

    for (const ok of ['', null, undefined, 'bull', 'myapp', '{myapp}', 'a:b', 'app-1_x.y']) {
        assert.equal(validatePrefix(ok), null, `expected "${ok}" to be valid`);
    }
    for (const bad of ['my app', ' myapp', 'my*', 'a?', '[x]', 'back\\slash', 'myapp:', 'x'.repeat(101), 42]) {
        assert.notEqual(validatePrefix(bad), null, `expected "${bad}" to be rejected`);
    }
    assert.equal(escapeGlob('a*b?[c]\\'), 'a\\*b\\?\\[c\\]\\\\');
});

test('parseLibraryVersion: reads meta.version', () => {
    assert.deepEqual(parseLibraryVersion('bullmq:5.78.1'), { raw: 'bullmq:5.78.1', library: 'bullmq', version: '5.78.1', major: 5 });
    assert.equal(parseLibraryVersion('bullmq:3.0.0').major, 3);
    assert.equal(parseLibraryVersion('bullmq-pro:7.1.0').library, 'bullmq-pro');
    assert.equal(parseLibraryVersion(null), null);
    assert.equal(parseLibraryVersion(''), null);
    assert.equal(parseLibraryVersion('weird').major, null);
});

test('groupMetaKeys: groups queues by prefix, ignores non-meta keys', () => {
    const groups = groupMetaKeys([
        'bull:orders:meta', 'bull:emails:meta', 'bull:a:b:meta',
        'myapp:billing:meta', '{tag}:q:meta',
        'bull:orders:wait', 'meta', ':x:meta', 'bull::meta', 'nocolon:meta',
    ]);
    // Biggest first, then by name; 'nocolon:meta' has no queue part.
    assert.deepEqual(groups.map(g => [g.prefix, g.queues]), [['bull', 3], ['{tag}', 1], ['myapp', 1]]);
    assert.deepEqual(groups[0].sampleQueues, ['orders', 'emails', 'a:b']);
    assert.equal(groupMetaKeys(['p:q:meta'], { maxQueueSamples: 0 })[0].sampleQueues.length, 0);
});

test('parseClientList: only counts clients under the given prefix', () => {
    const b64 = (s) => Buffer.from(s).toString('base64');
    const raw = [
        `id=1 addr=a name=myapp:${b64('orders')}:w:w1 age=1 idle=0 flags=b`,
        `id=2 addr=b name=bull:${b64('orders')} age=1 idle=0 flags=b`,
        `id=3 addr=c name=myapp.x:${b64('orders')} age=1 idle=0 flags=b`,
    ].join('\n');
    const custom = parseClientList(raw, 'myapp');
    assert.deepEqual(Object.keys(custom.byQueue), ['orders']);
    assert.equal(custom.byQueue.orders.workers.length, 1);
    assert.equal(custom.byQueue.orders.workers[0].workerName, 'w1');
    // The "." in a prefix is literal, not a regex wildcard.
    assert.equal(parseClientList(raw, 'myapp.x').byQueue.orders.workers.length, 1);
    assert.equal(parseClientList(raw).byQueue.orders.workers.length, 1);
});

test('readJobField: data paths, @name and @data', () => {
    const raw = '{"user":{"id":7,"tags":["a"]},"n":null,"e":"","flag":false}';
    const parsed = parseJobData(raw);
    assert.equal(readJobField('user.id', raw, parsed, 'send'), '7');
    assert.equal(readJobField('flag', raw, parsed, 'send'), 'false');
    for (const missing of ['user', 'user.tags', 'n', 'e', 'nope', 'user.id.deeper', '']) {
        assert.equal(readJobField(missing, raw, parsed, 'send'), null, missing);
    }
    assert.equal(readJobField('@name', raw, parsed, 'send'), 'send');
    assert.equal(readJobField('@name', raw, parsed, null), null);
    assert.equal(readJobField('@data', raw, parsed, 'send'), createHash('sha1').update(raw).digest('hex'));
    assert.equal(readJobField('@data', null, undefined, 'send'), null);
    // Unparseable data: data paths are missing, @name/@data still work.
    assert.equal(parseJobData('{bad'), undefined);
    assert.equal(readJobField('user.id', '{bad', undefined, 'send'), null);
    assert.equal(readJobField('@name', '{bad', undefined, 'send'), 'send');
    assert.equal(parseJobData('"just a string"'), undefined);
});

test('profiles: presets, validation and normalisation', () => {
    assert.deepEqual(presetProfile('generic'), {
        preset: 'generic', dedupField: '@data', entityField: '', topicField: '@name',
        payloadField: '', orderByPath: '', significantFields: [], noiseKeys: ['updated_at', 'updatedAt'], columns: [], historyDays: 0,
    });
    // The Shopify preset is exactly the behaviour from before profiles existed.
    const shopify = presetProfile('shopify-webhook');
    assert.equal(shopify.dedupField, 'webhookId');
    assert.equal(shopify.entityField, 'payload.id');
    assert.equal(shopify.orderByPath, 'payload.updated_at');
    assert.ok(shopify.significantFields.includes('line_items'));
    assert.ok(shopify.noiseKeys.includes('fulfillable_quantity'));

    // Missing fields come from the named preset; lists are trimmed and de-duplicated.
    const { profile } = normalizeProfile({
        preset: 'custom', dedupField: ' requestId ', entityField: 'user.id',
        significantFields: ['amount', ' amount', 'status'], ignored: 'x',
    });
    assert.equal(profile.dedupField, 'requestId');
    assert.equal(profile.topicField, '@name');
    assert.deepEqual(profile.significantFields, ['amount', 'status']);
    assert.equal(profile.ignored, undefined);

    const rejects = [
        null, [], 'x', { preset: 'nope' },
        { dedupField: 'a b' }, { dedupField: 'a..b' }, { dedupField: 42 },
        { payloadField: '@data' }, { orderByPath: '@name' },
        { significantFields: 'amount' }, { significantFields: ['a.b'] }, { noiseKeys: [1] },
        { significantFields: Array.from({ length: 51 }, (_, i) => `f${i}`) },
    ];
    for (const input of rejects) {
        assert.ok(normalizeProfile(input).error, `expected rejection: ${JSON.stringify(input)}`);
    }
    for (const name of Object.keys(PRESETS)) assert.equal(normalizeProfile({ preset: name }).error, undefined);
});

test('detectPreset: majority of Shopify envelopes, else generic', () => {
    const hook = { webhookId: 'h', webhookTopic: 'orders/updated', payload: { id: 1 } };
    assert.equal(detectPreset([]), 'generic');
    assert.equal(detectPreset([undefined, null, 'x']), 'generic');
    assert.equal(detectPreset([hook, hook, { userId: 1 }]), 'shopify-webhook');
    assert.equal(detectPreset([hook, { userId: 1 }]), 'generic');
    assert.equal(detectPreset([{ webhookId: 'h', payload: {} }]), 'generic'); // no topic
});

test('nestedDiff / diffPayloadEvents: noise keys come from the caller', () => {
    const prev = [{ id: 1, qty: 1, shipped: false }];
    const next = [{ id: 1, qty: 1, shipped: true }];
    assert.deepEqual(nestedDiff(prev, next, 'items').map(d => d.noise), [false]);
    assert.deepEqual(nestedDiff(prev, next, 'items', 12, new Set(['shipped'])).map(d => d.noise), [true]);

    const ev = (jobId, items, t) => {
        const payload = { items };
        return { jobId, topic: 't', receivedAt: t, updatedAt: null, payload, keyStrings: { items: JSON.stringify(items) } };
    };
    const matched = [ev('2', next, '2024-01-01T00:00:02Z'), ev('1', prev, '2024-01-01T00:00:01Z')];
    const withNoise = diffPayloadEvents(matched.slice(), ['items'], new Set(['shipped']));
    assert.equal(withNoise.significantTransitions, 0);
    assert.equal(withNoise.churnTransitions, 1);
    const without = diffPayloadEvents(matched.slice(), ['items'], new Set());
    assert.equal(without.significantTransitions, 1);
});

test('inspect: stream entries are filtered to one job and timed by id', () => {
    const entries = [
        ['1000-0', ['event', 'added', 'jobId', '7', 'name', 'n']],
        ['1001-0', ['event', 'added', 'jobId', '70', 'name', 'other']],
        ['1002-1', ['event', 'drained']],
        ['1003-0', ['event', 'active', 'jobId', '7', 'prev', 'waiting']],
    ];
    assert.deepEqual(parseStreamEntries(entries, 7), [
        { streamId: '1000-0', at: 1000, event: 'added', fields: { name: 'n' } },
        { streamId: '1003-0', at: 1003, event: 'active', fields: { prev: 'waiting' } },
    ]);
});

test('inspect: parseJobKey keeps a colon in the prefix', () => {
    assert.deepEqual(parseJobKey('bull:emails:42'), { prefix: 'bull', queueName: 'emails', id: '42' });
    assert.deepEqual(parseJobKey('{app}:v2:emails:42'), { prefix: '{app}:v2', queueName: 'emails', id: '42' });
    assert.equal(parseJobKey('emails:42'), null);
    assert.equal(parseJobKey(null), null);
});

test('inspect: attempts pair retries with stacks newest-first', () => {
    const ev = (at, event, fields = {}) => ({ at, event, fields });
    const events = [
        ev(1, 'added'),
        ev(2, 'active'), ev(5, 'waiting', { prev: 'active' }),      // failed, retried at once
        ev(6, 'active'), ev(9, 'delayed', { delay: '100' }),        // failed, backoff
        ev(100, 'waiting', { prev: 'delayed' }),
        ev(101, 'active'), ev(110, 'failed', { failedReason: 'boom 3' }),
        ev(110, 'retries-exhausted', { attemptsMade: '3' }),
    ];
    // Stack limit 2: the first attempt's stack was trimmed.
    const job = { state: 'failed', stacktrace: ['Error: boom 2\n at b', 'Error: boom 3\n at c'] };
    const { attempts, source } = buildAttempts(job, events);
    assert.equal(source, 'events');
    assert.deepEqual(attempts.map((a) => [a.number, a.outcome, a.durationMs, a.reason]), [
        [1, 'retried', 3, null],
        [2, 'retried', 3, 'Error: boom 2'],
        [3, 'failed', 9, 'boom 3'],
    ]);
    assert.equal(attempts[1].retryAt, 100);
    assert.equal(attempts[2].stack, 'Error: boom 3\n at c');
});

test('inspect: attempts fall back to stacks, and a running attempt stays open', () => {
    const fallback = buildAttempts({ state: 'failed', failedReason: 'final', stacktrace: ['Error: a', 'Error: b'] }, []);
    assert.equal(fallback.source, 'stacktrace');
    assert.deepEqual(fallback.attempts.map((a) => a.reason), ['Error: a', 'final']);

    const running = buildAttempts({ state: 'active', stacktrace: [] }, [{ at: 5, event: 'active', fields: {} }]);
    assert.deepEqual(running.attempts.map((a) => a.outcome), ['running']);
    assert.equal(stackMessage(''), null);
});

test('inspect: timeline fills gaps from the job hash only when events are missing', () => {
    const job = { state: 'completed', timestamp: 10, processedOn: 20, finishedOn: 30 };
    const fromHash = buildTimeline(job, []);
    assert.deepEqual(fromHash.map((i) => [i.at, i.event, i.source]), [[10, 'added', 'job'], [20, 'active', 'job'], [30, 'completed', 'job']]);

    const events = [{ at: 11, event: 'added', fields: {} }, { at: 21, event: 'active', fields: {} }, { at: 31, event: 'completed', fields: {} }];
    assert.ok(buildTimeline(job, events).every((i) => i.source === 'events'));
    assert.equal(buildTimeline({ ...job, state: 'failed' }, []).at(-1).event, 'failed');
});

test('inspect: copies drop identity, flow, repeat and dedupe options', () => {
    assert.deepEqual(
        copyableOpts({ jobId: 'x', parent: { id: '1', queue: 'bull:p' }, repeat: {}, deduplication: { id: 'd' }, attempts: 3, delay: 5 }),
        { attempts: 3, delay: 5 }
    );
    assert.deepEqual(copyableOpts(undefined), {});
});

test('debug: active jobs without a lock are flagged', () => {
    const now = 10_000;
    assert.equal(classifyActiveJob({ id: '1', lockTtl: 25000, processedOn: 4000, now }).status, 'locked');
    const lost = classifyActiveJob({ id: '2', lockTtl: -2, processedOn: 4000, stalledCounter: 2, now });
    assert.deepEqual([lost.status, lost.runningMs, lost.stalledCounter, lost.lockTtlMs], ['no-lock', 6000, 2, null]);
});

test('debug: scheduler status from its next job', () => {
    const now = 1_000_000;
    const s = { key: 'nightly', name: 'report', every: 60000, next: now + 5000, template: {} };
    assert.equal(classifyScheduler(s, { exists: true }, now).status, 'scheduled');
    assert.equal(classifyScheduler(s, { exists: true }, now).nextJobId, `repeat:nightly:${now + 5000}`);
    assert.equal(classifyScheduler(s, { exists: false }, now).status, 'missing');
    const late = classifyScheduler({ ...s, next: now - 120000 }, { exists: true }, now);
    assert.deepEqual([late.status, late.overdueMs], ['overdue', 120000]);
    assert.equal(classifyScheduler({ ...s, next: now - 120000 }, { exists: true, processedOn: now - 1000 }, now).status, 'running');
    assert.equal(classifyScheduler({ ...s, limit: 3, iterationCount: 3 }, { exists: false }, now).status, 'ended');
    // Legacy repeatable keys have no per-run job id we can check.
    const legacy = classifyScheduler({ key: 'report:abc::UTC:0 * * * *', name: 'report', id: 'abc', pattern: '0 * * * *', next: now }, null, now);
    assert.deepEqual([legacy.status, legacy.nextJobId], ['legacy', null]);
});

test('debug: deduplication keys - an owner-less key without TTL is an orphan', () => {
    const live = { exists: true, finishedOn: null };
    const done = { exists: true, finishedOn: 5 };
    assert.equal(classifyDedupKey({ dedupId: 'a', jobId: '1', ttlMs: -1, job: live }).status, 'active');
    assert.equal(classifyDedupKey({ dedupId: 'a', jobId: '1', ttlMs: 9000, job: done }).status, 'ttl');
    assert.equal(classifyDedupKey({ dedupId: 'a', jobId: '1', ttlMs: -1, job: done }).status, 'orphan');
    assert.equal(classifyDedupKey({ dedupId: 'a', jobId: '1', ttlMs: -1, job: { exists: false } }).status, 'orphan');
    assert.equal(classifyDedupKey({ dedupId: 'a', jobId: '1', ttlMs: 500, job: { exists: false } }).status, 'stale');

    const ev = (id, at) => ({ event: 'deduplicated', at, fields: { deduplicationId: id } });
    assert.deepEqual(countDroppedAdds([ev('x', 1), ev('y', 2), ev('x', 3), { event: 'added', fields: {} }]),
        [{ dedupId: 'x', dropped: 2, lastAt: 3 }, { dedupId: 'y', dropped: 1, lastAt: 2 }]);
});

test('debug: failure trends bucket by cause and flag new / rising ones', () => {
    const f = (at, reason, id = String(at)) => ({ id, at, reason });
    const failures = [
        f(5, 'timeout after 30000ms'), f(65, 'timeout after 31000ms'),
        f(70, 'ECONNREFUSED 10.0.0.1:6379'), f(80, 'ECONNREFUSED 10.0.0.2:6379'), f(95, 'ECONNREFUSED 10.0.0.3:6379'),
        f(200, 'outside window'),
    ];
    const r = bucketFailures(failures, { from: 0, to: 100, buckets: 4, completedCounts: [3, 0, 1, 0] });
    assert.deepEqual(r.totals, [1, 0, 2, 2]);
    assert.equal(r.total, 5);
    assert.deepEqual(r.failureRate, [0.25, null, 2 / 3, 1]);
    const [conn, timeout] = r.causes;
    assert.equal(conn.count, 3);
    assert.deepEqual(conn.series, [0, 0, 1, 2]);
    assert.equal(conn.isNew, true);
    assert.equal(timeout.isNew, false);
    assert.equal(timeout.rising, false);
});

test('debug: payload filter operators', () => {
    assert.equal(matchesFilter('7', 'eq', 7), true);
    assert.equal(matchesFilter('', 'neq', 7), false);
    assert.equal(matchesFilter('Hello', 'contains', 'ell'), true);
    assert.equal(matchesFilter('Hello', 'starts', 'he'), true);
    assert.equal(matchesFilter('', 'exists'), false);
    assert.equal(matchesFilter(null, 'missing'), true);
    assert.equal(matchesFilter('10', 'gt', '9'), true);
    assert.equal(matchesFilter('abc', 'lt', '9'), false);
    assert.equal(matchesFilter('1', 'bogus', '1'), false);
});

test('slo: budget used, status and fast burn', () => {
    const now = 100 * 3600000;
    const rule = { metric: 'wait_p95_ms', threshold: 1000, objective: 90, window_hours: 24 };
    // 100 samples a minute apart; the last `bad` of them breach.
    const rows = (bad, total = 100) => Array.from({ length: total }, (_, i) => ({
        captured_at: now - (total - 1 - i) * 60000,
        wait_p95_ms: i >= total - bad ? 5000 : 200,
    }));
    const ok = evaluateSlo(rows(5), rule, now);
    assert.deepEqual([ok.status, ok.attainedPct, ok.budgetUsed, ok.current], ['ok', 95, 0.5, 5000]);
    // 5 bad, all in the last hour: 5 of 61 samples (the hour is inclusive) = 0.82x budget.
    assert.equal(ok.burnRate1h, 0.82);
    assert.equal(evaluateSlo(rows(8), rule, now).status, 'at-risk');
    assert.equal(evaluateSlo(rows(10), rule, now).status, 'breached');
    // Fast burn: half of the last hour bad, budget of the whole window not yet 75% used.
    const long = Array.from({ length: 1440 }, (_, i) => ({ captured_at: now - (1439 - i) * 60000, wait_p95_ms: i >= 1410 ? 5000 : 200 }));
    const burn = evaluateSlo(long, rule, now);
    assert.equal(burn.status, 'at-risk');
    assert.ok(burn.budgetUsed < 0.75 && burn.burnRate1h >= 2, JSON.stringify(burn));
    // A week-long window needs a steeper hour (5% of a week's budget = 8.4x).
    assert.equal(evaluateSlo(long, { ...rule, window_hours: 168 }, now).status, 'ok');
    // Too few samples, and samples outside the window are ignored.
    assert.equal(evaluateSlo(rows(0, 4), rule, now).status, 'no-data');
    assert.equal(evaluateSlo(rows(0), { ...rule, window_hours: 0.01 }, now).status, 'no-data');
});

test('slo: floors only count while backlogged, failure rate from rates', () => {
    const now = 10_000_000;
    const at = (i) => now - i * 60000;
    const idle = Array.from({ length: 10 }, (_, i) => ({ captured_at: at(i), backlog: 0, processed_per_min: 0, workers: 0 }));
    assert.equal(evaluateSlo(idle, { metric: 'processed_per_min', threshold: 5, objective: 99, window_hours: 1 }, now).status, 'no-data');
    assert.equal(evaluateSlo(idle, { metric: 'workers', threshold: 1, objective: 99, window_hours: 1 }, now).status, 'no-data');
    const busy = idle.map((r) => ({ ...r, backlog: 10, processed_per_min: 2, failed_per_min: 1 }));
    assert.equal(evaluateSlo(busy, { metric: 'processed_per_min', threshold: 5, objective: 99, window_hours: 1 }, now).status, 'breached');
    const fr = evaluateSlo(busy, { metric: 'failure_rate_pct', threshold: 60, objective: 99, window_hours: 1 }, now);
    assert.deepEqual([fr.status, fr.current], ['ok', 50]);
});

test('slo: which transitions notify', () => {
    assert.equal(shouldNotify(null, 'breached'), true);
    assert.equal(shouldNotify('ok', 'at-risk'), true);
    assert.equal(shouldNotify('at-risk', 'breached'), true);
    assert.equal(shouldNotify('breached', 'at-risk'), false);
    assert.equal(shouldNotify('breached', 'ok'), true);
    assert.equal(shouldNotify(null, 'ok'), false);
    assert.equal(shouldNotify('ok', 'no-data'), false);
    assert.equal(shouldNotify('no-data', 'ok'), false);
});

test('slo: rule validation', () => {
    const base = { name: 'Fast emails', queueName: 'emails', metric: 'wait_p95_ms', threshold: 30000, objective: 99, windowHours: 24 };
    assert.deepEqual(normalizeSloRule(base).rule, { ...base, enabled: true, notifySlack: true, webhookUrl: null });
    assert.match(normalizeSloRule({ ...base, metric: 'nope' }).error, /metric/);
    assert.match(normalizeSloRule({ ...base, objective: 100 }).error, /objective/);
    assert.match(normalizeSloRule({ ...base, windowHours: 200 }).error, /windowHours/);
    assert.match(normalizeSloRule({ ...base, windowHours: 1.5 }).error, /windowHours/);
    assert.match(normalizeSloRule({ ...base, webhookUrl: 'file:///etc/passwd' }).error, /webhookUrl/);
    assert.equal(normalizeSloRule({ ...base, webhookUrl: 'https://hooks.example.test/x' }).rule.webhookUrl, 'https://hooks.example.test/x');
    assert.match(normalizeSloRule({ ...base, name: '  ' }).error, /name/);
});

test('prometheus: text format, escaping, skipped values', () => {
    assert.equal(escapeLabelValue('a"b\\c\nd'), 'a\\"b\\\\c\\nd');
    const out = formatMetrics([
        { name: 'q_jobs', help: 'Jobs.', type: 'gauge', samples: [
            { labels: { queue: 'say "hi"', state: 'waiting' }, value: 3 },
            { labels: { queue: 'x' }, value: null },
        ] },
        { name: 'empty_family', help: 'Nothing.', type: 'gauge', samples: [{ labels: {}, value: undefined }] },
        { name: 'up', help: 'Up.', type: 'gauge', samples: [{ labels: {}, value: 1 }] },
    ]);
    assert.equal(out, '# HELP q_jobs Jobs.\n# TYPE q_jobs gauge\nq_jobs{queue="say \\"hi\\"",state="waiting"} 3\n# HELP up Up.\n# TYPE up gauge\nup 1\n');
    assert.throws(() => formatMetrics([{ name: 'bad-name', help: '', type: 'gauge', samples: [] }]));
});

test('throughput state: delayed and running jobs are not backlog (real cases)', () => {
    // emails-shard-3: one delayed retry, in = out. Was "growing", then "draining · clears in 10m".
    const lane3 = classifyQueue({ counts: { delayed: 1 }, rate: { processedPerMin: 11.75, addedPerMin: 11.75 } });
    assert.deepEqual([lane3.state, lane3.backlog.ready, lane3.backlog.scheduled, lane3.eta.atNetRateMs], ['keeping-up', 0, 1, null]);
    // emails-shard-5: the job in progress, sampling noise 23.06 vs 23.28. Was "growing".
    const lane5 = classifyQueue({ counts: { active: 1 }, rate: { processedPerMin: 23.06, addedPerMin: 23.28 } });
    assert.deepEqual([lane5.state, lane5.backlog.running], ['keeping-up', 1]);
    // A real, steady backlog within noise is "keeping up", not "growing".
    assert.equal(classifyQueue({ counts: { waiting: 40 }, rate: { processedPerMin: 100, addedPerMin: 103 } }).state, 'keeping-up');
});

test('throughput state: growing, draining, stalled, busy, paused, idle', () => {
    const at = (counts, p, a, extra = {}) => classifyQueue({ counts, rate: { processedPerMin: p, addedPerMin: a }, ...extra, now: 0 });
    assert.equal(at({ waiting: 50 }, 10, 20).state, 'growing');
    const draining = at({ waiting: 100, delayed: 7 }, 30, 10);
    assert.equal(draining.state, 'draining');
    assert.equal(draining.eta.atNetRateMs, 5 * 60000); // 100 ready / 20 per min, delayed ignored
    assert.equal(draining.eta.ignoringIncomingMs, Math.round((100 / 30) * 60000));
    assert.equal(at({ waiting: 5 }, 0, 3).state, 'stalled');
    assert.equal(at({ waiting: 5, active: 2 }, 0, 0).state, 'busy');
    assert.equal(at({ waiting: 5 }, 10, 0, { paused: true }).state, 'paused');
    assert.equal(at({ delayed: 9 }, 0, 0).state, 'idle');
    assert.equal(at({}, 0.05, 0).state, 'keeping-up');
    assert.equal(estimateConcurrency(118, 3), 0.006);
    assert.equal(estimateConcurrency(1, 1), 0.001); // tiny but never 0
    assert.equal(estimateConcurrency(60, 2500), 2.5);
    assert.equal(estimateConcurrency(0, 3), null);
});

test('throughput history overlay: averages per sampler pass, idle passes count as zero', () => {
    const live = {
        name: 'q', paused: false, counts: { waiting: 30 },
        backlog: {}, window: { source: 'events' }, events: {}, rate: {},
        duration: { avgMs: 9, p95Ms: 12 }, wait: { p95Ms: 5, samples: 3 },
    };
    // 10 passes in the window; this queue appeared in 4 of them.
    const h = { samples: 4, processed_sum: 40, added_sum: 80, failed_sum: 4, duration_weighted_sum: 40 * 200, duration_weight: 40, duration_p95_max: 900, wait_p95_max: 3000 };
    const out = applyHistory(live, h, { windowMs: 3 * 3600000, passes: 10, coverageMs: 10 * 60000, now: 0 });
    assert.deepEqual([out.rate.processedPerMin, out.rate.addedPerMin, out.rate.failedPerMin], [4, 8, 0.4]);
    assert.equal(out.state, 'growing');
    assert.deepEqual(out.window, { requestedMs: 3 * 3600000, effectiveMs: 600000, truncated: true, source: 'history', samples: 10 });
    assert.deepEqual([out.duration.avgMs, out.duration.p95Ms, out.duration.p95IsWorstMinute], [200, 900, true]);
    assert.equal(out.wait.p95Ms, 3000);
    assert.deepEqual(out.events, { estimated: true, completed: 36, failed: 4, added: 80 });
    // Never seen in the window: idle, live timings kept.
    const idle = applyHistory(live, undefined, { windowMs: 900000, passes: 15, coverageMs: 900000, now: 0 });
    assert.deepEqual([idle.rate.processedPerMin, idle.state, idle.window.truncated, idle.duration.avgMs], [0, 'stalled', false, 9]);
});

test('throughput totals: ready backlog, sign of the backlog change, clear time', () => {
    const q = (ready, eta, p, a, scheduled = 0) => ({
        backlog: { ready, scheduled, running: 0, total: ready + scheduled, waiting: ready, active: 0 },
        eta: { atNetRateMs: eta }, events: {}, rate: { processedPerMin: p, addedPerMin: a },
    });
    // The real summary: 373.37 out, 372.53 in, one delayed job. Was "-0.84 · shrinking · clears in 1m 11s".
    const real = summarizeThroughput([q(0, null, 373.37, 372.53, 1)]);
    assert.deepEqual([real.trend, real.backlogChangePerMin, real.ready, real.scheduled, real.readyClearsInMs], ['steady', -0.84, 0, 1, 0]);
    assert.equal(summarizeThroughput([q(10, 60000, 50, 20), q(5, 120000, 10, 5)]).readyClearsInMs, 120000);
    assert.equal(summarizeThroughput([q(10, 60000, 50, 20), q(5, null, 1, 9)]).readyClearsInMs, null);
    assert.equal(summarizeThroughput([q(0, null, 10, 30)]).trend, 'growing');
});

test('slo: queue patterns', () => {
    const lanes = queueMatcher('emails-shard-*');
    assert.deepEqual(['emails-shard-0', 'emails-shard-12', 'emails-shard-', 'uploads-queue', 'x-emails-shard-1'].map(lanes), [true, true, true, false, false]);
    assert.equal(queueMatcher('*')('anything'), true);
    assert.equal(queueMatcher('emails')('emails'), true);
    assert.equal(queueMatcher('emails')('emails-2'), false);
    // Regex characters in names are literal.
    assert.equal(queueMatcher('a.b*')('a.bc'), true);
    assert.equal(queueMatcher('a.b*')('axbc'), false);
});

test('analyzeEventSample: wait runs to the first attempt, duration covers the last', () => {
    const ev = (ts, event, jobId) => [`${ts}-0`, ['event', event, 'jobId', jobId]];
    // Added at 0, first attempt at 100 fails, retried with backoff, last
    // attempt 60000..60500 completes. Stream read newest-first.
    const entries = [
        ev(60500, 'completed', 'j'),
        ev(60000, 'active', 'j'),
        ev(30200, 'active', 'j'),
        ev(100, 'active', 'j'),
        ev(0, 'added', 'j'),
    ];
    const r = analyzeEventSample(entries, ev(0, 'added', 'j'), { windowMs: 120000, maxEntries: 1000, now: 61000 });
    assert.equal(r.wait.p95Ms, 100);        // was 60000 (counted the retries)
    assert.equal(r.duration.p95Ms, 500);    // the last attempt
});

test('analyzeEventSample: waitRecent counts a start once, in the sample right after it', () => {
    const ev = (ts, event, jobId) => [`${ts}-0`, ['event', event, 'jobId', jobId]];
    const minute = 60000;
    // A burst: "slow" waited 120 s and started at minute 3. Afterwards the
    // queue is healthy: one job a minute, each waiting 1 s.
    const events = [
        ev(1 * minute, 'added', 'slow'),
        ev(3 * minute, 'active', 'slow'),
        ...[4, 5, 6, 7, 8].flatMap((m) => [
            ev(m * minute - 30000, 'added', `ok${m}`),
            ev(m * minute - 29000, 'active', `ok${m}`),
        ]),
    ].sort((a, b) => Number(b[0].split('-')[0]) - Number(a[0].split('-')[0]));
    const sampleAt = (now) => analyzeEventSample(
        events.filter(([id]) => { const ts = Number(id.split('-')[0]); return ts <= now && ts >= now - 5 * minute; }),
        null,
        { windowMs: 5 * minute, maxEntries: 1000, now, recentWaitMs: minute },
    );

    // The whole-window p95 stays at 120 s for as long as the job's added and
    // active events are both inside the 5-minute window: this is the lag that
    // inflated the SLO.
    assert.deepEqual([3, 4, 5].map((m) => sampleAt(m * minute + 1).wait.p95Ms), [120000, 120000, 120000]);
    // The recent value reports it once, then the healthy 1 s.
    assert.deepEqual([3, 4, 5, 6].map((m) => sampleAt(m * minute + 1).waitRecent.p95Ms), [120000, 1000, 1000, 1000]);
});

test('analyzeEventSample: waitRecent is null when not asked for and empty when nothing started', () => {
    const ev = (ts, event, jobId) => [`${ts}-0`, ['event', event, 'jobId', jobId]];
    const entries = [ev(50000, 'active', 'a'), ev(40000, 'added', 'a')];
    const base = { windowMs: 300000, maxEntries: 100, now: 200000 };
    assert.equal(analyzeEventSample(entries, null, base).waitRecent, null);
    const quiet = analyzeEventSample(entries, null, { ...base, recentWaitMs: 60000 });
    assert.equal(quiet.wait.samples, 1);
    // No start in the last minute: no value, so the SLO skips this sample
    // instead of scoring it with an old wait.
    assert.deepEqual([quiet.waitRecent.samples, quiet.waitRecent.p95Ms], [0, null]);
});

test('recentWaitWindow: time since the last stored sample, bounded by the window', () => {
    const W = 300000;
    assert.equal(recentWaitWindow(1_000_000, 940_000, W), 60000);
    // First run, or a clock that went backwards: read the whole window.
    assert.equal(recentWaitWindow(1_000_000, undefined, W), W);
    assert.equal(recentWaitWindow(1_000_000, 1_000_500, W), W);
    // A long gap cannot reach past what the sample reads.
    assert.equal(recentWaitWindow(1_000_000, 100_000, W), W);
    assert.equal(recentWaitWindow(1_000_000, 999_900, W), 1000);
});

// ---- Blocked queues, and the queue board's words ----

test('analyzeEventSample: lastFinishedAt is the newest completed or failed event', () => {
    const ev = (ts, event, jobId) => [`${ts}-0`, ['event', event, 'jobId', jobId]];
    const entries = [ev(9000, 'added', 'c'), ev(8000, 'active', 'b'), ev(7000, 'failed', 'a'), ev(5000, 'completed', 'z')];
    const opts = { windowMs: 60000, maxEntries: 100, now: 10000 };
    assert.equal(analyzeEventSample(entries, null, opts).lastFinishedAt, 7000);
    assert.equal(analyzeEventSample([ev(9000, 'added', 'c')], null, opts).lastFinishedAt, null);
});

test('detectBlocked: one job far slower than usual, jobs waiting, nothing finishing', () => {
    const now = 1_000_000;
    // The production case: jobs take ~0.4 s, one has run 298 s, 145 wait, and
    // the last finish was 298 s ago.
    const base = {
        backlog: { ready: 145 },
        longestActive: { jobId: 'sync-2ff06efa', runningMs: 298000 },
        duration: { p95Ms: 1040, avgMs: 430 },
        lastFinishedAt: now - 298000,
        now,
    };
    assert.deepEqual(detectBlocked(base), {
        jobId: 'sync-2ff06efa', runningMs: 298000, typicalMs: 1040, quietMs: 298000, waiting: 145,
    });

    // Nobody waiting: a long job hurts no one.
    assert.equal(detectBlocked({ ...base, backlog: { ready: 0 } }), null);
    // Not long enough yet (under a minute).
    assert.equal(detectBlocked({ ...base, longestActive: { jobId: 'x', runningMs: 59000 } }), null);
    // A queue whose jobs normally run for minutes is not blocked by one.
    assert.equal(detectBlocked({ ...base, duration: { p95Ms: 120000 } }), null);
    assert.ok(detectBlocked({ ...base, duration: { p95Ms: 120000 }, longestActive: { jobId: 'x', runningMs: 41 * 60000 }, lastFinishedAt: null }));
    // Other workers are still finishing jobs: not blocked.
    assert.equal(detectBlocked({ ...base, lastFinishedAt: now - 5000 }), null);
    // Nothing to compare the running time against: no verdict.
    assert.equal(detectBlocked({ ...base, duration: { p95Ms: null, avgMs: null } }), null);
    assert.equal(detectBlocked({ ...base, longestActive: null }), null);
    // Last finish older than the sampled window: the job's own running time.
    assert.equal(detectBlocked({ ...base, lastFinishedAt: null }).quietMs, 298000);
    // The avg stands in when there is no p95.
    assert.equal(detectBlocked({ ...base, duration: { avgMs: 430 } }).typicalMs, 430);
});

test('board: durations and rates read the way people say them', () => {
    assert.deepEqual([45000, 60000, 298000, 3600000, 7380000].map(formatDuration), ['45s', '1m', '4m 58s', '1h', '2h 3m']);
    assert.equal(formatDuration(-1), '');
    assert.deepEqual([354.4, 12, 9.96, 0.44, 0.02, 0, null].map(formatRate), ['354', '12', '10', '0.4', '<0.1', '0', '0']);
});

const flowEntry = (over = {}) => ({
    state: 'keeping-up', paused: false, blocked: null,
    backlog: { ready: 0 }, rate: { addedPerMin: 10, processedPerMin: 10 }, eta: { atNetRateMs: null },
    ...over,
});

test('board: the verdict names the blocked queue and says the rest is fine', () => {
    const names = ['emails-shard-3', 'uploads-queue', 'crm-sync-queue'];
    const counts = { 'emails-shard-3': { waiting: 145, active: 1, failed: 0 }, 'uploads-queue': { waiting: 0 }, 'crm-sync-queue': {} };
    const flow = {
        'emails-shard-3': flowEntry({
            state: 'busy', backlog: { ready: 145 }, rate: { addedPerMin: 42, processedPerMin: 0 },
            blocked: { jobId: 'J1', runningMs: 298000, quietMs: 298000, typicalMs: 1040, waiting: 145 },
        }),
        'uploads-queue': flowEntry({ rate: { addedPerMin: 354, processedPerMin: 356 } }),
        'crm-sync-queue': flowEntry({ rate: { addedPerMin: 35, processedPerMin: 35 } }),
    };
    const rows = buildRows(names, counts, flow);
    assert.deepEqual(rows.map((r) => [r.name, r.state, r.needsYou, r.label]), [
        ['emails-shard-3', 'blocked', true, 'blocked 4m 58s'],
        ['uploads-queue', 'keeping-up', false, 'keeping up'],
        ['crm-sync-queue', 'keeping-up', false, 'keeping up'],
    ]);
    const v = buildVerdict(rows);
    assert.equal(v.tone, 'bad');
    assert.equal(v.headline, 'One queue is blocked. Everything else is keeping up.');
    assert.deepEqual(v.points, [{
        queue: 'emails-shard-3', jobId: 'J1',
        text: 'has finished nothing for 4m 58s. 145 jobs wait behind one job.',
    }]);
    assert.deepEqual(v.figures, [
        { label: 'Arriving', value: '431 a minute' },
        { label: 'Finished', value: '391 a minute' },
        { label: 'Waiting', value: '145', loud: true },
        { label: 'Failed', value: '0', loud: false },
    ]);
    // Worst first.
    assert.equal([...rows].sort((a, b) => attentionScore(b) - attentionScore(a))[0].name, 'emails-shard-3');
});

test('board: calm, quiet, loading and the other kinds of trouble', () => {
    const one = (name, c, f) => buildRows([name], { [name]: c }, f === undefined ? null : { [name]: f });

    const calm = buildVerdict(one('q', { waiting: 0 }, flowEntry()));
    assert.deepEqual([calm.tone, calm.headline, calm.points.length], ['ok', 'Everything is keeping up.', 0]);

    const idle = buildVerdict(one('q', {}, flowEntry({ state: 'idle', rate: { addedPerMin: 0, processedPerMin: 0 } })));
    assert.equal(idle.headline, 'Nothing is happening right now.');
    assert.equal(buildVerdict([]).headline, 'No queues here yet.');

    const loading = buildVerdict(one('q', { waiting: 3, failed: 2 }), { loaded: false });
    assert.deepEqual([loading.tone, loading.headline], ['loading', 'Reading the queues…']);
    assert.deepEqual(loading.figures.map((f) => f.label), ['Waiting', 'Failed']);

    const stalled = buildVerdict(one('q', { waiting: 1 }, flowEntry({ state: 'stalled', backlog: { ready: 1 }, rate: { addedPerMin: 0, processedPerMin: 0 } })));
    assert.deepEqual([stalled.tone, stalled.headline, stalled.points[0].text],
        ['bad', 'One queue has no worker.', 'has 1 job ready and no worker is taking it.']);

    const growing = buildVerdict(one('q', { waiting: 80 }, flowEntry({ state: 'growing', backlog: { ready: 80 }, rate: { addedPerMin: 141, processedPerMin: 60 } })));
    assert.deepEqual([growing.tone, growing.headline, growing.points[0].text],
        ['attention', 'One queue is falling behind.', 'gets 141 a minute and finishes 60. 80 jobs are waiting.']);

    const failed = buildVerdict(one('q', { failed: 6 }, flowEntry()));
    assert.deepEqual([failed.tone, failed.headline, failed.points[0].text],
        ['attention', '6 failed jobs are waiting for a decision.', 'has 6 failed jobs.']);

    const paused = buildVerdict(one('q', { paused: true, waiting: 2 }, flowEntry({ state: 'paused', paused: true, backlog: { ready: 2 } })));
    assert.deepEqual([paused.headline, paused.points[0].text], ['One queue is paused.', 'is paused with 2 jobs waiting.']);

    // Draining shows how long is left, and is not a problem.
    const [draining] = one('q', { waiting: 40 }, flowEntry({ state: 'draining', backlog: { ready: 40 }, eta: { atNetRateMs: 125000 } }));
    assert.deepEqual([draining.label, draining.needsYou], ['catching up, 2m 5s left', false]);

    // Long lists are cut, and say how many are left out.
    const many = buildRows(['a', 'b', 'c', 'd', 'e', 'f'], Object.fromEntries('abcdef'.split('').map((n) => [n, { failed: 1 }])), Object.fromEntries('abcdef'.split('').map((n) => [n, flowEntry()])));
    const cut = buildVerdict(many);
    assert.deepEqual([cut.points.length, cut.more, cut.headline], [4, 2, '6 failed jobs are waiting for a decision.']);
});

test('board: drawing helpers stay inside their box', () => {
    assert.equal(sparkPoints([0, 5, 10], 100, 18, 1.5), '1.5,16.5 50,9 98.5,1.5');
    assert.equal(sparkPoints([0, 0, 0], 100, 18, 1.5), '1.5,16.5 50,16.5 98.5,16.5');
    assert.equal(sparkPoints([1]), '');
    assert.deepEqual([0, 35, 354, 9999].map((r) => pipeHeight(r, 354)), [9, 14, 24, 24]);
    // A queue doing less than one job a minute draws near the floor.
    assert.equal(sparkPoints([0.2, 0.4], 100, 18, 1.5), '1.5,13.5 98.5,10.5');
    assert.deepEqual([0, 1, 145, 1000, 50000].map((w) => pipeFill(w)), [0, 10, 72, 100, 100]);
});

test('blockedFinding: a blocked queue is a problem the Health panel names', () => {
    assert.equal(blockedFinding(null), null);
    assert.equal(blockedFinding(undefined), null);
    const f = blockedFinding({ jobId: '25', runningMs: 85000, typicalMs: 481, quietMs: 85000, waiting: 21 });
    assert.equal(f.level, 'error');
    assert.equal(f.code, 'blocked');
    assert.match(f.text, /^Blocked: 21 job\(s\) wait behind job 25, which has been running for 1m 25s\./);
    assert.match(f.text, /normally take about 481ms, and nothing has finished for 1m 25s/);
    assert.match(blockedFinding({ jobId: null, runningMs: 3600000, typicalMs: 2000, quietMs: 60000, waiting: 1 }).text,
        /^Blocked: 1 job\(s\) wait behind one job, which has been running for 1h\. .*about 2s, .*for 1m\./);

    assert.equal(humanDuration(0), '0ms');
    assert.equal(humanDuration(999), '999ms');
    assert.equal(humanDuration(1000), '1s');
    assert.equal(humanDuration(60000), '1m');
    assert.equal(humanDuration(3725000), '1h 2m');
    assert.equal(humanDuration(NaN), 'an unknown time');
});

test('retryAdvice: the worker\'s own word, then the kind of error, else no opinion', () => {
    const basis = (input) => retryAdvice(input)?.basis ?? null;

    // UnrecoverableError: named in the stack, or the job failed with retries to spare.
    assert.equal(basis({ reason: 'Order 9 was unavailable; refusing to treat it as zero', stack: 'UnrecoverableError: Order 9 was unavailable\n    at reconcile (worker.js:10:3)' }), 'marked-permanent');
    assert.equal(basis({ reason: 'whatever', total: 10, stoppedEarly: 6 }), 'marked-permanent');
    assert.equal(basis({ reason: 'whatever', total: 10, stoppedEarly: 4 }), null);
    assert.equal(basis({ reason: 'SMTP timeout', stack: 'UnrecoverableError: SMTP timeout' }), 'marked-permanent', 'beats the wording');
    assert.equal(retryAdvice({ reason: 'x', stack: 'UnrecoverableError: x' }).verdict, 'unlikely');

    // The error kind usually repeats.
    for (const reason of [
        'Order 55 not found in database', 'Customer does not exist', 'Request failed with status code 404',
        'Invalid email address', 'Validation failed: total must be positive', 'Request failed with status code 422',
        '401 Unauthorized', 'Forbidden', "Cannot read properties of undefined (reading 'id')", 'x.map is not a function',
        "Template 'receipt' is missing variable order.total", 'Duplicate entry 7 for key PRIMARY', 'TypeError: boom',
    ]) assert.equal(basis({ reason }), 'error-kind', reason);

    // Temporary: a retry may help.
    for (const reason of [
        'SMTP timeout after 30000 ms', 'connect ETIMEDOUT 10.0.0.1:443', 'read ECONNRESET', 'socket hang up',
        'Request failed with status code 429', 'Rate limit exceeded', 'Request failed with status code 503', 'Bad Gateway',
        'Deadlock found when trying to get lock', 'getaddrinfo ENOTFOUND api.example.com', 'Connection was closed',
    ]) {
        assert.equal(basis({ reason }), 'transient', reason);
        assert.equal(retryAdvice({ reason }).verdict, 'may-help');
    }

    // Used every automatic retry on an error of no known kind.
    assert.equal(basis({ reason: 'Mailbox is full', total: 4, usedAllRetries: 4 }), 'retried-already');
    assert.equal(basis({ reason: 'SMTP timeout', total: 4, usedAllRetries: 4 }), 'transient', 'a temporary error stays temporary');

    // No evidence, or mixed evidence: say nothing rather than guess.
    for (const reason of ['Mailbox is full', 'Something went wrong', '', null, undefined, 'Not found: upstream timeout']) {
        assert.equal(retryAdvice({ reason }), null, String(reason));
    }
    assert.equal(retryAdvice(), null);
    for (const text of Object.values(RETRY_TEXT)) assert.ok(text.length > 40);
});

test('retryAdvice helpers: stack traces and attempt counts as BullMQ stores them', () => {
    assert.equal(latestStack(['Error: first', 'UnrecoverableError: last']), 'UnrecoverableError: last');
    assert.equal(latestStack(JSON.stringify(['Error: a', 'Error: b'])), 'Error: b');
    assert.equal(latestStack('[]'), null);
    assert.equal(latestStack(null), null);
    assert.equal(latestStack('not json'), 'not json');

    assert.deepEqual(attemptUse(1, 3), { stoppedEarly: 1, usedAllRetries: 0 });
    assert.deepEqual(attemptUse(3, 3), { stoppedEarly: 0, usedAllRetries: 1 });
    assert.deepEqual(attemptUse(1, 1), { stoppedEarly: 0, usedAllRetries: 0 }, 'one allowed attempt tells us nothing');
    assert.deepEqual(attemptUse(undefined, undefined), { stoppedEarly: 0, usedAllRetries: 0 });
});

test('retry advice on screen: a badge, and a confirm that must be read when a retry is unlikely to help', () => {
    const unlikely = retryAdvice({ reason: 'Order 55 not found' });
    const maybe = retryAdvice({ reason: 'SMTP timeout' });
    assert.deepEqual(retryBadge(unlikely), { label: 'Retry unlikely to help', className: 'badge badge-warning' });
    assert.deepEqual(retryBadge(maybe), { label: 'Retry may help', className: 'badge badge-info' });
    assert.equal(retryBadge(null), null);

    const base = { title: 'Retry failure group', message: 'Move 5 job(s) back to waiting?', confirmText: 'Retry 5' };
    assert.deepEqual(retryConfirm(null, base), { ...base, type: 'info' });
    assert.deepEqual(retryConfirm(maybe, base), { ...base, type: 'info' });
    const warned = retryConfirm(unlikely, base);
    assert.equal(warned.type, 'danger');
    assert.equal(warned.confirmText, 'Retry anyway');
    assert.ok(warned.message.startsWith(unlikely.text));
    assert.ok(warned.message.endsWith(base.message));

    assert.deepEqual(unlikelyShare([{ count: 13, retry: unlikely }, { count: 6, retry: maybe }, { count: 4, retry: null }, { count: 2, retry: unlikely }]), { causes: 2, jobs: 15 });
    assert.deepEqual(unlikelyShare(), { causes: 0, jobs: 0 });
});

test('approvals page wording: server facts, the warning, and the outcome', () => {
    const retry = { action: 'retry_jobs', preview: { requested: 9, found: 9, missing: 0, failed: 9, notFailed: 0, retryUnlikely: 9, jobNames: ['refund'] } };
    assert.deepEqual(previewFacts(retry), ['All 9 jobs were failed when this was asked.', 'Job names: refund.']);
    assert.equal(approvalWarning(retry), 'A retry is unlikely to help for these jobs: they will most likely fail the same way.');

    const mixed = { action: 'retry_jobs', preview: { requested: 4, found: 3, missing: 1, failed: 2, notFailed: 1, retryUnlikely: 1, jobNames: [] } };
    assert.deepEqual(previewFacts(mixed), ['2 of 4 jobs were failed when this was asked.', '1 job was not failed and cannot be retried.', '1 job id did not exist.']);
    assert.match(approvalWarning(mixed), /^A retry is unlikely to help for 1 of these 2 jobs/);
    assert.equal(approvalWarning({ action: 'retry_jobs', preview: { failed: 3, retryUnlikely: 0 } }), null);

    const remove = { action: 'remove_jobs', preview: { requested: 2, found: 2, missing: 0, failed: 1, notFailed: 1, retryUnlikely: 1, jobNames: [] } };
    assert.deepEqual(previewFacts(remove), ['2 of 2 jobs existed when this was asked, 1 of them failed.']);
    assert.equal(approvalWarning(remove), 'Deleted jobs cannot be brought back.');
    assert.deepEqual(previewFacts({ action: 'pause_queue', preview: null }), []);
    assert.match(approvalWarning({ action: 'pause_queue' }), /take no new jobs/);
    assert.equal(approvalWarning({ action: 'resume_queue' }), null);

    assert.equal(resultText({ status: 'executed', result: { requested: 9, succeeded: 9, failed: [] } }), 'Done for all 9 jobs.');
    assert.equal(resultText({ status: 'executed', result: { requested: 9, succeeded: 7, failed: [{}, {}] } }), 'Done for 7 of 9; 2 could not be changed.');
    assert.equal(resultText({ status: 'executed', result: { success: true } }), 'Done.');
    assert.equal(resultText({ status: 'failed', result: { error: 'Redis is down' } }), 'It could not run: Redis is down');
    assert.equal(resultText({ status: 'rejected' }), 'Rejected. Nothing was changed.');
    assert.equal(resultText({ status: 'expired' }), 'Nobody decided in time. Nothing was changed.');
    assert.equal(resultText({ status: 'pending' }), '');
    for (const status of Object.keys(STATUS_LABEL)) assert.match(statusBadge(status), /^badge badge-/);
});

test('known causes: a note is checked, matched to the right queue, and beats the guessed advice', () => {
    const base = { causeKey: 'Order <n> not found', title: 'Order was deleted in the shop', queuePattern: 'orders' };
    assert.deepEqual(normalizeNote({ ...base, explanation: '  Happens after a merchant deletes a draft.  ', action: 'clean', link: 'https://example.com/pr/698' }).note, {
        causeKey: 'Order <n> not found', title: 'Order was deleted in the shop', explanation: 'Happens after a merchant deletes a draft.',
        queuePattern: 'orders', action: 'clean', link: 'https://example.com/pr/698',
    });
    assert.deepEqual(normalizeNote(base).note, { ...base, explanation: null, action: null, link: null });
    for (const [bad, pattern] of [
        [{ ...base, title: 'no' }, /title is required/],
        [{ ...base, causeKey: '' }, /causeKey is required/],
        [{ ...base, queuePattern: ' ' }, /queuePattern is required/],
        [{ ...base, action: 'obliterate' }, /action must be one of/],
        [{ ...base, link: 'javascript:alert(1)' }, /http\(s\) URL/],
        [{ ...base, link: 'not a url' }, /http\(s\) URL/],
        [{ ...base, explanation: 'x'.repeat(2001) }, /at most 2000/],
        [null, /causeKey is required/],
    ]) assert.match(normalizeNote(bad).error, pattern);

    const notes = [
        { id: 1, causeKey: 'K', queuePattern: '*', updatedAt: 30 },
        { id: 2, causeKey: 'K', queuePattern: 'emails-shard-*', updatedAt: 20 },
        { id: 3, causeKey: 'K', queuePattern: 'emails-shard-3', updatedAt: 10 },
        { id: 4, causeKey: 'other', queuePattern: '*', updatedAt: 99 },
    ];
    assert.equal(findNote(notes, 'emails-shard-3', 'K').id, 3, 'the exact queue wins');
    assert.equal(findNote(notes, 'emails-shard-5', 'K').id, 2, 'then a pattern');
    assert.equal(findNote(notes, 'orders', 'K').id, 1, 'then every queue');
    assert.equal(findNote(notes, 'orders', 'missing'), null);
    assert.equal(findNote([], 'orders', 'K'), null);

    const guessed = { verdict: 'may-help', basis: 'transient', text: 'looks temporary' };
    assert.deepEqual(adviceWithNote(guessed, null), guessed);
    assert.deepEqual(adviceWithNote(guessed, { action: null, title: 't' }), guessed);
    assert.deepEqual(adviceWithNote(guessed, { action: 'investigate', title: 't' }), guessed);
    assert.equal(adviceWithNote(null, null), null);
    const no = adviceWithNote(guessed, { action: 'no-retry', title: 'The API key was revoked.' });
    assert.deepEqual([no.verdict, no.basis], ['unlikely', 'known-cause']);
    assert.equal(no.text, "Your team's note says: do not retry. The API key was revoked.");
    assert.equal(adviceWithNote(guessed, { action: 'clean', title: 't' }).verdict, 'unlikely');
    assert.equal(adviceWithNote({ verdict: 'unlikely', basis: 'error-kind', text: 'x' }, { action: 'retry', title: 'Fixed in the last deploy.' }).verdict, 'may-help');

    // The screen offers exactly the actions the server accepts.
    assert.deepEqual(NOTE_ACTION_OPTIONS.map(([value]) => value).filter(Boolean), Object.keys(NOTE_ACTIONS));
    assert.deepEqual(NOTE_ACTION_OPTIONS.filter(([value]) => value).map(([, label]) => label), Object.values(NOTE_ACTIONS));
    for (const [value] of NOTE_ACTION_OPTIONS) assert.match(noteBadgeClass(value), /^badge badge-/);
});

test('known causes on screen: scope in words, the form, and notes for failures not happening now', () => {
    assert.equal(noteScope('*', 'orders'), 'every queue in this connection');
    assert.equal(noteScope('orders', 'orders'), 'this queue');
    assert.equal(noteScope('emails-shard-*', 'emails-shard-3'), 'queues matching emails-shard-*');

    assert.deepEqual(noteForm({ key: 'K' }, 'orders'), { causeKey: 'K', title: '', explanation: '', action: '', link: '', queuePattern: 'orders' });
    assert.deepEqual(noteForm({ key: 'K', known: { title: 'T', explanation: null, action: 'clean', link: null, queuePattern: '*' } }, 'orders'),
        { causeKey: 'K', title: 'T', explanation: '', action: 'clean', link: '', queuePattern: '*' });

    for (const [pattern, name, expected] of [['*', 'a', true], ['a', 'a', true], ['a', 'b', false], ['emails-shard-*', 'emails-shard-12', true], ['emails-shard-*', 'x-emails-shard-1', false], ['a.b*', 'aXb1', false], ['a.b*', 'a.b1', true]]) {
        assert.equal(patternMatches(pattern, name), expected, `${pattern} vs ${name}`);
    }
    const notes = [{ id: 1, queuePattern: 'orders' }, { id: 2, queuePattern: '*' }, { id: 3, queuePattern: 'emails' }];
    assert.deepEqual(notesNotSeen(notes, [{ known: { id: 1 } }, { known: null }], 'orders').map((n) => n.id), [2]);
    assert.deepEqual(notesNotSeen(), []);
});


// --- Job-list columns picked from the job data --------------------------------
import { readPath, cellText, columnLabel, parseColumns, suggestColumns } from '../../src/utils/jobColumns.js';
import { normalizeProfile as normalizeProfileForColumns, presetProfile as presetForColumns, PRESETS as PRESETS_FOR_COLUMNS } from '../services/queue/profiles.js';

test('columns: no preset shows a column by itself', () => {
    for (const name of Object.keys(PRESETS_FOR_COLUMNS)) {
        assert.deepEqual(presetForColumns(name).columns, [], name);
    }
});

test('columns: the profile keeps valid paths and refuses bad ones', () => {
    assert.deepEqual(normalizeProfileForColumns({ columns: [' tenant ', 'customer.id', 'tenant'] }).profile.columns, ['tenant', 'customer.id']);
    assert.match(normalizeProfileForColumns({ columns: ['a b'] }).error, /not a field path/);
    assert.match(normalizeProfileForColumns({ columns: ['@name'] }).error, /not a field path/);
    assert.match(normalizeProfileForColumns({ columns: ['a', 'b', 'c', 'd', 'e'] }).error, /at most 4/);
    assert.match(normalizeProfileForColumns({ columns: 'tenant' }).error, /must be a list/);
});

test('columns: readPath reads nested fields and never walks into prototypes', () => {
    const data = { tenant: 'acme', customer: { id: 7 }, list: [1, 2] };
    assert.equal(readPath(data, 'tenant'), 'acme');
    assert.equal(readPath(data, 'customer.id'), 7);
    assert.equal(readPath(data, 'customer.missing'), undefined);
    assert.equal(readPath(data, 'list.length'), undefined);
    assert.equal(readPath(data, 'constructor'), undefined);
    assert.equal(readPath(null, 'tenant'), undefined);
});

test('columns: cell text is short and plain', () => {
    assert.equal(cellText(undefined), null);
    assert.equal(cellText(''), null);
    assert.equal(cellText(0), '0');
    assert.equal(cellText(false), 'false');
    assert.equal(cellText({ a: 1 }), '{...}');
    assert.equal(cellText([1, 2, 3]), '[3 items]');
    assert.equal(cellText('x'.repeat(100)).length, 48);
    assert.equal(columnLabel('payload.customer.id'), 'customer.id');
});

test('columns: parseColumns explains what is wrong', () => {
    assert.deepEqual(parseColumns('tenant, customer.id, tenant').columns, ['tenant', 'customer.id']);
    assert.deepEqual(parseColumns('  ').columns, []);
    assert.match(parseColumns('a, b, c, d, e').error, /at most 4/);
    assert.match(parseColumns('first name').error, /not a field path/);
});

test('columns: suggestions prefer fields that repeat across jobs', () => {
    const jobs = [
        { data: { id: 'a1', tenant: 'acme', meta: { region: 'eu' }, body: 'x'.repeat(200) } },
        { data: { id: 'a2', tenant: 'acme', meta: { region: 'eu' }, rare: 1 } },
        { data: { id: 'a3', tenant: 'globex', meta: { region: 'us' } } },
        { data: 'not an object' },
    ];
    const found = suggestColumns(jobs);
    assert.deepEqual(found.slice(0, 2).sort(), ['meta.region', 'tenant']);
    assert.ok(found.includes('id'));
    assert.ok(!found.includes('body'), 'long text is not a column');
    assert.ok(!found.includes('rare'), 'a field in under half of the jobs is not offered');
    assert.ok(!suggestColumns(jobs, ['tenant']).includes('tenant'));
    assert.deepEqual(suggestColumns([]), []);
});


// --- Saved job history: the pure parts ----------------------------------------
import {
    parseHistoryEvents, foldEvents, pickFields, parseData, nextStreamId, compareStreamIds, streamTime,
    normalizeHistoryDays, normalizeCountField, jsonPathFor, breakdownSummary,
} from '../services/queue/historyEvents.js';

test('history: the profile keeps a valid number of days, off by default', () => {
    assert.equal(normalizeProfileForColumns({}).profile.historyDays, 0);
    assert.equal(normalizeProfileForColumns({ historyDays: 7 }).profile.historyDays, 7);
    for (const bad of [-1, 1.5, 91, 'week']) {
        assert.match(normalizeProfileForColumns({ historyDays: bad }).error, /historyDays/);
    }
    assert.equal(normalizeHistoryDays(undefined), 0);
    assert.equal(normalizeHistoryDays('30'), 30);
});

test('history: stream ids order by time then sequence', () => {
    assert.equal(streamTime('1795897673395-3'), 1795897673395);
    assert.equal(nextStreamId('1795897673395-3'), '1795897673395-4');
    assert.equal(nextStreamId('0-0'), '0-1');
    assert.equal(compareStreamIds('5-0', '5-1'), -1);
    assert.equal(compareStreamIds('10-0', '9-9'), 1);
    assert.equal(compareStreamIds('7-2', '7-2'), 0);
});

test('history: events fold into one change per job', () => {
    const entries = [
        ['100-0', ['event', 'added', 'jobId', '1', 'name', 'send']],
        ['100-1', ['event', 'waiting', 'jobId', '1']],
        ['105-0', ['event', 'active', 'jobId', '1', 'prev', 'waiting']],
        ['106-0', ['event', 'delayed', 'jobId', '1', 'delay', '500']],
        ['110-0', ['event', 'active', 'jobId', '1', 'prev', 'waiting']],
        ['120-0', ['event', 'failed', 'jobId', '1', 'failedReason', 'boom', 'prev', 'active']],
        ['121-0', ['event', 'drained']],
        ['130-0', ['event', 'completed', 'jobId', '2', 'returnvalue', '{}', 'prev', 'active']],
    ];
    const events = parseHistoryEvents(entries);
    assert.deepEqual(events.map((e) => e.event), ['added', 'active', 'active', 'failed', 'completed']);
    const [one, two] = foldEvents(events);
    assert.deepEqual(one, { jobId: '1', fresh: true, attempts: 2, firstAt: 100, name: 'send', addedAt: 100,
        status: 'failed', startedAt: 110, finishedAt: 120, reason: 'boom' });
    assert.equal(two.fresh, false, 'no added event in the batch');
    assert.deepEqual([two.status, two.finishedAt, two.attempts], ['completed', 130, 0]);
});

test('history: a job id that is used again starts over', () => {
    const events = parseHistoryEvents([
        ['100-0', ['event', 'failed', 'jobId', 'daily', 'failedReason', 'old']],
        ['200-0', ['event', 'added', 'jobId', 'daily', 'name', 'report']],
    ]);
    const [job] = foldEvents(events);
    assert.deepEqual([job.fresh, job.status, job.reason, job.addedAt], [true, 'waiting', undefined, 200]);
});

test('history: only plain picked values are saved', () => {
    const data = { tenant: 'acme', customer: { id: 7, vip: false, tags: ['a'] }, note: 'x'.repeat(500), empty: '' };
    assert.deepEqual(pickFields(data, ['tenant', 'customer.id', 'customer.vip', 'customer.tags', 'customer', 'empty', 'missing']),
        { tenant: 'acme', 'customer.id': '7', 'customer.vip': 'false' });
    assert.equal(pickFields(data, ['note']).note.length, 200);
    assert.deepEqual(pickFields(data, ['constructor', 'a b']), {});
    assert.deepEqual(pickFields('text', ['tenant']), {});
    assert.deepEqual(parseData('{"a":1}'), { a: 1 });
    assert.equal(parseData('{bad'), undefined);
    assert.equal(parseData(null), undefined);
});

test('history: the field to count by is @name or a path', () => {
    assert.equal(normalizeCountField('@name'), '@name');
    assert.equal(normalizeCountField('customer.id'), 'customer.id');
    assert.equal(normalizeCountField('a"b'), null);
    assert.equal(normalizeCountField('@data'), null);
    assert.equal(jsonPathFor('customer.id'), '$."customer.id"');
});

test('history: the headline says who has the most, in plain words', () => {
    const rangeText = 'in the last 24 hours';
    assert.equal(breakdownSummary({ rows: [], total: 0, label: 'tenant', rangeText }), 'No jobs were recorded in the last 24 hours.');
    assert.equal(
        breakdownSummary({ rows: [{ value: 'acme', total: 1200 }, { value: null, total: 300 }, { value: 'globex', total: 500 }], total: 2000, label: 'tenant', rangeText }),
        'acme has 1,200 of 2,000 jobs (60%) in the last 24 hours, ahead of 1 other value.'
    );
    assert.equal(
        breakdownSummary({ rows: [{ value: null, total: 5 }], total: 5, label: 'tenant', rangeText }),
        '5 jobs were recorded in the last 24 hours, none with a value for tenant.'
    );
});

import { rangeOptions, fieldLabel, runTimeText, historyNotes } from '../../src/utils/jobHistory.js';
import { rangeWords } from '../services/queue/historyEvents.js';

test('history: ranges never go past the days a queue keeps', () => {
    assert.deepEqual(rangeOptions(1).map((o) => o.hours), [1, 24]);
    assert.deepEqual(rangeOptions(7).map((o) => o.hours), [1, 24, 168]);
    assert.deepEqual(rangeOptions(90).map((o) => o.hours), [1, 24, 168, 720, 2160]);
    assert.equal(rangeWords(1), 'in the last hour');
    assert.equal(rangeWords(24), 'in the last 24 hours');
    assert.equal(rangeWords(168), 'in the last 7 days');
    assert.equal(fieldLabel('@name'), 'Job name');
    assert.equal(fieldLabel('customer.id'), 'customer.id');
});

test('history: run time reads the way people say it', () => {
    assert.equal(runTimeText(null), '-');
    assert.equal(runTimeText(40.4), '40 ms');
    assert.equal(runTimeText(2400), '2.4s');
    assert.equal(runTimeText(45000), '45s');
    assert.equal(runTimeText(190000), '3m 10s');
    assert.equal(runTimeText(7200000), '2h');
});

test('history: the small print says what the numbers leave out', () => {
    const clean = historyNotes({ status: {}, totals: { unread: 0, gone: 0 }, truncated: false, fields: ['tenant', '@name'] });
    assert.deepEqual(clean, []);
    const notes = historyNotes({
        status: { lastError: 'ECONNREFUSED', gapAt: Date.UTC(2026, 10, 29, 10, 0) },
        totals: { unread: 1, gone: 3 }, truncated: true, fields: ['@name'],
    });
    assert.equal(notes.length, 6);
    assert.match(notes[0], /last read failed: ECONNREFUSED/);
    assert.match(notes[1], /dropped some events/);
    assert.match(notes[2], /^1 job was removed from Redis before the dashboard could read its data, so it has no value\.$/);
    assert.match(notes[3], /^3 jobs left Redis/);
    assert.match(notes[5], /Add columns/);
});
