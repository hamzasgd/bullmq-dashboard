// Roles, read-only connections, user management and OIDC single sign-on.
// Uses a throwaway SQLite file, a real Express app with the real routers and
// middleware, and a fake OIDC provider on a random local port. No Redis.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import http from 'node:http';
import { generateKeyPairSync, sign as cryptoSign, randomBytes } from 'node:crypto';

process.env.DB_PATH = join(tmpdir(), `bullmq-dashboard-security-${process.pid}.db`);
process.env.JWT_SECRET = randomBytes(32).toString('hex');
const { default: express } = await import('express');
const { default: jwt } = await import('jsonwebtoken');
const { default: db } = await import('../config/database.js');
const { authMiddleware } = await import('../middleware/auth.js');
const { POLICY, authorize, matchPolicy, hasRole } = await import('../security/policy.js');
const { REDIS_WRITE_METHODS } = await import('../security/readOnlyGuard.js');
const sessionManager = await import('../sessionManager.js');
const oidc = await import('../auth/oidc.js');
const { QueueManager } = await import('../services/QueueManager.js');

const routers = {
    '/api/auth': (await import('../routes/auth.js')).default,
    '/api/sessions': (await import('../routes/sessions.js')).default,
    '/api/connections': (await import('../routes/connections.js')).default,
    '/api/audit-logs': (await import('../routes/audit.js')).default,
    '/api/users': (await import('../routes/users.js')).default,
    '/api/agent-keys': (await import('../routes/agents.js')).default,
    '/api/agent-requests': (await import('../routes/agentRequests.js')).default,
    '/api#obs': (await import('../routes/observability.js')).default,
    '/api#queues': (await import('../routes/queues.js')).default,
    '/api#alerts': (await import('../routes/alerts.js')).default,
    '/api#known': (await import('../routes/knownCauses.js')).default,
};
const PUBLIC = new Set(['POST /api/auth/register', 'POST /api/auth/login', 'GET /api/auth/options', 'GET /api/auth/oidc/login', 'GET /api/auth/oidc/callback']);

let server;
let base;
before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', routers['/api/auth']);
    for (const [mount, router] of Object.entries(routers)) {
        if (mount === '/api/auth') continue;
        app.use(mount.split('#')[0], authMiddleware, router);
    }
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    server?.close();
    db.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(process.env.DB_PATH + suffix, { force: true });
});

// --- policy -----------------------------------------------------------------

function routesOf(router, prefix) {
    const out = [];
    for (const layer of router.stack) {
        if (!layer.route) continue;
        for (const method of Object.keys(layer.route.methods)) {
            out.push(`${method.toUpperCase()} ${prefix}${layer.route.path === '/' ? '' : layer.route.path}`);
        }
    }
    return out;
}

test('policy: every route is covered and every rule is a real route', () => {
    const all = Object.entries(routers).flatMap(([mount, r]) => routesOf(r, mount.split('#')[0]));
    const missing = all.filter((r) => !PUBLIC.has(r) && !matchPolicy(r.split(' ')[0], r.split(' ')[1].replace(/:[A-Za-z]+/g, 'x')));
    assert.deepEqual(missing, [], 'add these routes to server/security/policy.js');
    const declared = new Set(all.map((r) => r.replace(/:[A-Za-z]+/g, ':p')));
    const stale = POLICY.map(([m, p]) => `${m} ${p.replace(/:[A-Za-z]+/g, ':p')}`).filter((r) => !declared.has(r));
    assert.deepEqual(stale, [], 'policy rules with no route');
});

test('policy: role ladder, read-only connections, fail closed', () => {
    const ro = (id) => id === '7';
    const can = (role, method, path, isReadOnly = () => false) => authorize({ method, path, role, isReadOnly }).allow;
    const retry = '/api/1/queues/emails/jobs/42/retry';
    assert.equal(can('viewer', 'GET', '/api/1/queues/emails/jobs/42/inspect'), true);
    assert.equal(can('viewer', 'POST', retry), false);
    assert.equal(can('operator', 'POST', retry), true);
    assert.equal(can('operator', 'PUT', '/api/1/alerts'), false);
    assert.equal(can('admin', 'PUT', '/api/1/alerts'), true);
    assert.equal(can('operator', 'PUT', '/api/1/queues/emails/limits'), false);
    // Read-only blocks Redis writes for everyone, but not reads or settings.
    assert.equal(can('admin', 'POST', '/api/7/queues/emails/jobs/42/retry', ro), false);
    assert.equal(can('admin', 'GET', '/api/7/queues/emails/jobs', ro), true);
    assert.equal(can('admin', 'PUT', '/api/7/queues/emails/profile', ro), true);
    // Literal beats parameter; unknown routes are admin-only; HEAD = GET.
    assert.equal(matchPolicy('POST', '/api/connections/test').rule.role, 'admin');
    assert.equal(matchPolicy('POST', '/api/connections/5/test').rule.role, 'viewer');
    assert.equal(can('operator', 'POST', '/api/something/new'), false);
    assert.equal(can('admin', 'POST', '/api/something/new'), true);
    assert.equal(can('viewer', 'HEAD', '/api/connections'), true);
    // Queue names are URL-decoded before matching.
    assert.equal(matchPolicy('GET', '/api/1/queues/a%2Fb/jobs').params.queueName, 'a/b');
    assert.equal(hasRole('viewer', 'self'), true);
    assert.equal(hasRole(undefined, 'self'), false);
});

test('read-only guard wraps every Redis-writing QueueManager method', async () => {
    const qm = new QueueManager();
    for (const name of REDIS_WRITE_METHODS) {
        await assert.rejects(() => qm[name](1, 'q', { read_only: 1 }), { status: 403 }, name);
    }
});

// --- HTTP: roles, read-only, users -------------------------------------------

const users = {};
function makeUser(username, role, extra = {}) {
    const id = Number(db.prepare("INSERT INTO users (username, password, role, auth_provider) VALUES (?, 'x', ?, 'local')").run(username, role).lastInsertRowid);
    if (extra.disabled) db.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(id);
    const session = sessionManager.createSession(id, 'test', '127.0.0.1');
    users[username] = { id, token: jwt.sign({ id, username, sessionId: session.sessionId }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
    return users[username];
}

const call = async (who, method, path, body) => {
    const res = await fetch(`${base}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${users[who].token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
};

test('HTTP: roles are enforced from the database on every request', async () => {
    makeUser('root', 'admin');
    makeUser('ops', 'operator');
    makeUser('eve', 'viewer');
    makeUser('gone', 'admin', { disabled: true });
    const conn = Number(db.prepare("INSERT INTO connections (name, host, port, read_only) VALUES ('ro', '127.0.0.1', 1, 1)").run().lastInsertRowid);

    assert.equal((await call(null, 'GET', '/api/connections')).status, 401);
    assert.equal((await call('gone', 'GET', '/api/connections')).status, 401);
    assert.equal((await call('eve', 'GET', '/api/connections')).status, 200);
    assert.equal((await call('eve', 'GET', '/api/auth/me')).body.role, 'viewer');
    assert.equal((await call('eve', 'GET', '/api/audit-logs')).status, 403);
    assert.equal((await call('eve', 'POST', `/api/${conn}/queues/q/jobs/1/retry`)).status, 403);
    assert.match((await call('ops', 'POST', `/api/${conn}/queues/q/jobs/1/retry`)).body.error, /read-only/);
    assert.match((await call('root', 'POST', `/api/${conn}/queues/q/empty`, { confirmQueueName: 'q' })).body.error, /read-only/);
    assert.equal((await call('ops', 'PUT', `/api/${conn}/alerts`, {})).status, 403);
    assert.equal((await call('ops', 'POST', '/api/users', { username: 'x', password: 'xxxxxxxx' })).status, 403);

    // Role changes apply to existing tokens immediately.
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(users.eve.id);
    assert.equal((await call('eve', 'GET', '/api/audit-logs')).status, 200);
    db.prepare("UPDATE users SET role = 'viewer' WHERE id = ?").run(users.eve.id);

    // Admin can flip read-only off; then the request reaches the handler.
    assert.equal((await call('root', 'PUT', `/api/connections/${conn}`, { name: 'ro', host: '127.0.0.1', port: 1, read_only: false })).status, 200);
    assert.equal(db.prepare('SELECT read_only FROM connections WHERE id = ?').get(conn).read_only, 0);
});

test('HTTP: user management keeps at least one active admin', async () => {
    const created = await call('root', 'POST', '/api/users', { username: 'newbie', password: 'correct horse', role: 'operator' });
    assert.equal(created.status, 200);
    assert.equal(created.body.role, 'operator');
    assert.equal((await call('root', 'POST', '/api/users', { username: 'newbie', password: 'correct horse' })).status, 409);
    assert.equal((await call('root', 'POST', '/api/users', { username: 'short', password: 'x' })).status, 400);
    assert.equal((await call('root', 'POST', '/api/users', { username: 'r', password: 'xxxxxxxx', role: 'god' })).status, 400);

    // root is the only active admin ("gone" is disabled).
    assert.equal((await call('root', 'PUT', `/api/users/${users.root.id}`, { role: 'viewer' })).status, 409);
    assert.equal((await call('root', 'PUT', `/api/users/${users.root.id}`, { disabled: true })).status, 409);
    assert.equal((await call('root', 'DELETE', `/api/users/${users.root.id}`)).status, 409);

    // Disabling ends the user's sessions.
    assert.equal((await call('root', 'PUT', `/api/users/${users.ops.id}`, { disabled: true })).status, 200);
    assert.equal((await call('ops', 'GET', '/api/connections')).status, 401);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(users.ops.id).n, 0);

    assert.equal((await call('root', 'DELETE', `/api/users/${created.body.id}`)).status, 200);
    assert.equal((await call('root', 'GET', '/api/users')).body.some((u) => u.username === 'newbie'), false);
});

// --- OIDC ---------------------------------------------------------------------

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: otherKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };

function signJwt(claims, { key = privateKey, kid = 'k1', alg = 'RS256' } = {}) {
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = enc({ alg, kid, typ: 'JWT' });
    const body = enc(claims);
    const sig = alg === 'none' ? '' : cryptoSign('sha256', Buffer.from(`${head}.${body}`), key).toString('base64url');
    return `${head}.${body}.${sig}`;
}

// A minimal provider: discovery, JWKS, token endpoint. `nextClaims` decides
// what the next ID token says; `tokenRequests` records what we sent.
const idp = { claims: null, sign: {}, tokenRequests: [] };
let idpServer;
let issuer;
before(async () => {
    idpServer = http.createServer((req, res) => {
        const url = new URL(req.url, issuer);
        const json = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
        if (url.pathname === '/.well-known/openid-configuration') {
            return json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, token_endpoint_auth_methods_supported: ['client_secret_basic'] });
        }
        if (url.pathname === '/jwks') return json({ keys: [jwk] });
        if (url.pathname === '/token') {
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', () => {
                idp.tokenRequests.push({ auth: req.headers.authorization, form: Object.fromEntries(new URLSearchParams(raw)) });
                json({ access_token: 'a', token_type: 'Bearer', id_token: signJwt(idp.claims, idp.sign) });
            });
            return undefined;
        }
        res.statusCode = 404;
        return res.end();
    });
    await new Promise((resolve) => idpServer.listen(0, '127.0.0.1', resolve));
    issuer = `http://127.0.0.1:${idpServer.address().port}`;
});
after(() => idpServer?.close());

const baseEnv = () => ({
    OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'dash', OIDC_CLIENT_SECRET: 's3cret',
    OIDC_REDIRECT_URI: 'http://localhost:3000/api/auth/oidc/callback',
});

// Run one sign-in: start, read state + nonce from the authorize URL, have the
// provider sign `claims` (a function of the nonce), finish.
async function ssoLogin(env, claimsFor, sign = {}) {
    oidc.resetOidcCache();
    const config = oidc.readConfig(env);
    const url = new URL(await oidc.startLogin(config));
    const nonce = url.searchParams.get('nonce');
    const now = Math.floor(Date.now() / 1000);
    idp.claims = { iss: issuer, aud: 'dash', sub: 'u-1', iat: now, exp: now + 300, nonce, ...claimsFor(nonce, now) };
    idp.sign = sign;
    return { url, user: await oidc.finishLogin(config, { code: 'c0de', state: url.searchParams.get('state') }) };
}

test('OIDC: full sign-in creates an account with a PKCE-protected code exchange', async () => {
    const env = { ...baseEnv(), OIDC_ROLE_MAP: 'ops-team=operator', OIDC_ALLOWED_DOMAINS: 'example.test' };
    const { url, user } = await ssoLogin(env, () => ({ email: 'ana@example.test', email_verified: true, name: 'Ana', groups: ['ops-team'] }));
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('client_id'), 'dash');
    assert.deepEqual([user.username, user.role, user.auth_provider, user.display_name], ['ana@example.test', 'operator', 'oidc', 'Ana']);
    const sent = idp.tokenRequests.at(-1);
    assert.equal(sent.auth, `Basic ${Buffer.from('dash:s3cret').toString('base64')}`);
    assert.equal(sent.form.redirect_uri, env.OIDC_REDIRECT_URI);
    assert.ok(sent.form.code_verifier.length >= 43);

    // Same subject again: same account, role follows the IdP.
    const again = await ssoLogin(env, () => ({ email: 'ana@example.test', groups: [] }));
    assert.equal(again.user.id, user.id);
    assert.equal(again.user.role, 'viewer');

    // SSO accounts cannot use the password form.
    const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'ana@example.test', password: 'anything' }) });
    assert.equal(res.status, 401);
});

test('OIDC: forged, misdirected, replayed and unauthorised sign-ins are refused', async () => {
    const env = baseEnv();
    const ok = (nonce) => ({ email: 'bo@example.test' });
    await assert.rejects(ssoLogin(env, ok, { key: otherKey }), /signature is invalid/);
    await assert.rejects(ssoLogin(env, ok, { alg: 'none' }), /algorithm "none"/);
    await assert.rejects(ssoLogin(env, ok, { kid: 'unknown' }), /No signing key/);
    await assert.rejects(ssoLogin(env, () => ({ aud: 'someone-else' })), /not meant for this client/);
    await assert.rejects(ssoLogin(env, () => ({ aud: ['dash', 'other'] })), /azp/);
    await assert.rejects(ssoLogin(env, () => ({ iss: 'https://evil.test' })), /different issuer/);
    await assert.rejects(ssoLogin(env, (n, now) => ({ exp: now - 3600 })), /expired/);
    await assert.rejects(ssoLogin(env, () => ({ nonce: 'stolen' })), /nonce/);
    await assert.rejects(ssoLogin({ ...env, OIDC_ALLOWED_DOMAINS: 'corp.test' }, () => ({ email: 'x@example.test' })), /domain is not allowed/);
    await assert.rejects(ssoLogin({ ...env, OIDC_DEFAULT_ROLE: 'none' }, () => ({ sub: 'nobody', email: 'n@example.test' })), /do not grant access/);
    await assert.rejects(ssoLogin({ ...env, OIDC_AUTO_CREATE: 'false' }, () => ({ sub: 'stranger' })), /No account/);

    // A state works once, and only from this process.
    oidc.resetOidcCache();
    const config = oidc.readConfig(env);
    const url = new URL(await oidc.startLogin(config));
    const state = url.searchParams.get('state');
    const now = Math.floor(Date.now() / 1000);
    idp.claims = { iss: issuer, aud: 'dash', sub: 'u-9', iat: now, exp: now + 300, nonce: url.searchParams.get('nonce') };
    idp.sign = {};
    await oidc.finishLogin(config, { code: 'c', state });
    await assert.rejects(oidc.finishLogin(config, { code: 'c', state }), /expired or was already used/);
    await assert.rejects(oidc.finishLogin(config, { error: 'access_denied', errorDescription: 'User said no' }), /User said no/);
});

test('OIDC: admin emails, and an SSO login never takes over a local account', async () => {
    db.prepare("INSERT INTO users (username, password, role, auth_provider) VALUES ('cara@example.test', 'x', 'viewer', 'local')").run();
    const { user } = await ssoLogin({ ...baseEnv(), OIDC_ADMIN_EMAILS: 'Cara@Example.test' }, () => ({ sub: 'cara-sub', email: 'cara@example.test' }));
    assert.equal(user.role, 'admin');
    assert.equal(user.username, 'cara@example.test-2');
    assert.equal(db.prepare("SELECT role FROM users WHERE username = 'cara@example.test'").get().role, 'viewer');

    // The options endpoint advertises SSO only when configured.
    const opts = await (await fetch(`${base}/api/auth/options`)).json();
    assert.equal(opts.sso, null);
    assert.equal(opts.passwordLogin, true);
});

test('HTTP: change password really changes it', async () => {
    const { default: bcrypt } = await import('bcryptjs');
    db.prepare('UPDATE users SET password = ? WHERE id = ?').run(await bcrypt.hash('old-password-1', 10), users.root.id);
    assert.equal((await call('root', 'POST', '/api/auth/change-password', { currentPassword: 'wrong', newPassword: 'new-password-1' })).status, 401);
    assert.equal((await call('root', 'POST', '/api/auth/change-password', { currentPassword: 'old-password-1', newPassword: 'short' })).status, 400);
    assert.equal((await call('root', 'POST', '/api/auth/change-password', { currentPassword: 'old-password-1', newPassword: 'new-password-1' })).status, 200);
    const login = async (password) => (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'root', password }) })).status;
    assert.equal(await login('old-password-1'), 401);
    assert.equal(await login('new-password-1'), 200);
});
