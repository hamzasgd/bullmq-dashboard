// The dashboard mounted inside another Express app at /ops/queues: API,
// permissions, SSO redirects and the UI must all work under the mount path.
// Own process (node --test runs each file separately), throwaway data dir.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync, existsSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import express from 'express';
import { createDashboard } from '../package.js';

const dataDir = join(tmpdir(), `bullmq-dashboard-embed-${process.pid}`);
let server;
let base;
let dashboard;

before(async () => {
    // Weak secrets are refused before anything is set up.
    await assert.rejects(createDashboard({ dataDir, jwtSecret: 'change-me', encryptionKey: 'x'.repeat(32) }), /jwtSecret/);
    await assert.rejects(createDashboard({ dataDir, jwtSecret: randomBytes(32).toString('hex'), encryptionKey: 'short' }), /encryptionKey/);

    const host = express();
    host.get('/', (req, res) => res.send('host app'));
    dashboard = await createDashboard({
        dataDir,
        jwtSecret: randomBytes(32).toString('hex'),
        encryptionKey: randomBytes(16).toString('hex'),
        background: false,
        // SSO pointed at a dead issuer: enough to see where its redirect goes.
        env: { OIDC_ISSUER: 'http://127.0.0.1:9', OIDC_CLIENT_ID: 'x', PUBLIC_URL: 'http://localhost/ops/queues' },
    });
    host.use('/ops/queues', dashboard);
    await new Promise((resolve) => { server = host.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    server?.close();
    await dashboard?.stop();
    rmSync(dataDir, { recursive: true, force: true });
});

const call = async (method, path, { token, body } = {}) => {
    const res = await fetch(`${base}${path}`, {
        method,
        redirect: 'manual',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text, headers: res.headers };
};

test('one dashboard per process', async () => {
    await assert.rejects(createDashboard({ jwtSecret: randomBytes(32).toString('hex'), encryptionKey: randomBytes(16).toString('hex') }), /already called/);
});

test('API, auth and permissions work under the mount path', async () => {
    assert.equal((await call('GET', '/')).text, 'host app');
    assert.equal((await call('GET', '/api/health')).status, 404, 'nothing leaks to the host root');
    assert.equal((await call('GET', '/ops/queues/api/health')).json.status, 'ok');
    assert.equal((await call('GET', '/ops/queues/api/auth/options')).json.needsFirstUser, true);

    const password = randomBytes(12).toString('hex');
    assert.equal((await call('POST', '/ops/queues/api/auth/register', { body: { username: 'root', password } })).status, 200);
    const { token } = (await call('POST', '/ops/queues/api/auth/login', { body: { username: 'root', password } })).json;
    assert.ok(token);
    assert.equal((await call('GET', '/ops/queues/api/auth/me', { token })).json.role, 'admin');

    // The policy sees /api/connections, not /ops/queues/api/connections: a
    // viewer may read connections (an unmatched path would be admin-only).
    await call('POST', '/ops/queues/api/users', { token, body: { username: 'vic', password: 'viewer-pass-1', role: 'viewer' } });
    const viewer = (await call('POST', '/ops/queues/api/auth/login', { body: { username: 'vic', password: 'viewer-pass-1' } })).json.token;
    assert.equal((await call('GET', '/ops/queues/api/connections', { token: viewer })).status, 200);
    assert.equal((await call('GET', '/ops/queues/api/audit-logs', { token: viewer })).status, 403);
    assert.equal((await call('GET', '/ops/queues/api/audit-logs', { token })).status, 200);

    assert.equal((await call('GET', '/ops/queues/api/nope', { token })).status, 404);
    assert.equal((await call('GET', '/ops/queues/metrics')).status, 404, 'metrics stay off without a token');
});

test('SSO redirects come back under the mount path', async () => {
    const res = await call('GET', '/ops/queues/api/auth/oidc/login');
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /^\/ops\/queues\/login#sso_error=/);
});

test('the UI is served under the mount path with a matching <base href>', { skip: !existsSync(new URL('../../dist/index.html', import.meta.url)) && 'run `npm run build` first' }, async () => {
    const page = await call('GET', '/ops/queues/connections/5/overview');
    assert.equal(page.status, 200);
    assert.match(page.text, /<base href="\/ops\/queues\/"><meta name="bullmq-dashboard-base" content="\/ops\/queues">/);
    assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
    // Every asset the page references resolves under the mount path.
    const assets = [...page.text.matchAll(/(?:src|href)="\.\/(assets\/[^"]+)"/g)].map((m) => m[1]);
    assert.ok(assets.length >= 2);
    for (const asset of assets) {
        const res = await call('GET', `/ops/queues/${asset}`);
        assert.equal(res.status, 200, asset);
    }
    // A missing asset is a plain 404, not the HTML page.
    const missing = await call('GET', '/ops/queues/assets/gone-123.js');
    assert.equal(missing.status, 404);
    assert.doesNotMatch(missing.headers.get('content-type'), /html/);
    // The built index uses relative asset URLs (vite base './').
    const built = readFileSync(new URL('../../dist/index.html', import.meta.url), 'utf8');
    assert.ok(!/(src|href)="\/assets\//.test(built));
});
