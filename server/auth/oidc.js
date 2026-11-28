// OpenID Connect single sign-on (authorization code flow with PKCE) against
// any standard provider: Google, Microsoft Entra ID, Okta, Auth0, Keycloak,
// Authentik, ... Configured with environment variables only, so the client
// secret never lands in the database:
//
//   OIDC_ISSUER            https://accounts.example.com (discovery is read from
//                          <issuer>/.well-known/openid-configuration)
//   OIDC_CLIENT_ID         client id
//   OIDC_CLIENT_SECRET     client secret (omit for a public client)
//   OIDC_REDIRECT_URI      https://dashboard.example.com/api/auth/oidc/callback
//                          (or set PUBLIC_URL and it is derived)
//   OIDC_SCOPES            default "openid email profile"
//   OIDC_PROVIDER_NAME     button label, default "SSO"
//   OIDC_ALLOWED_DOMAINS   comma list of email domains allowed to sign in
//   OIDC_DEFAULT_ROLE      viewer (default) | operator | admin | none (none =
//                          only mapped users may sign in)
//   OIDC_ROLE_CLAIM        claim holding groups/roles, default "groups"
//   OIDC_ROLE_MAP          "platform-admins=admin,oncall=operator"
//   OIDC_ADMIN_EMAILS      comma list of emails that are always admin
//   OIDC_AUTO_CREATE       "false" = only users who already signed in before
//
// When OIDC_ROLE_MAP or OIDC_ADMIN_EMAILS is set, an SSO user's role follows
// the identity provider at every sign-in. Otherwise the role is set on first
// sign-in (OIDC_DEFAULT_ROLE) and then managed on the Users page.
//
// The ID token's signature is verified against the provider's JWKS with
// node:crypto, plus iss / aud / azp / exp / iat / nonce.
import { createHash, createPublicKey, randomBytes, verify as cryptoVerify, constants } from 'node:crypto';
import bcrypt from 'bcryptjs';
import db from '../config/database.js';
import { ROLES } from '../security/policy.js';

const STATE_TTL_MS = 10 * 60000;
const MAX_PENDING = 1000;
const CACHE_TTL_MS = 10 * 60000;
const CLOCK_SKEW_S = 60;
const FETCH_TIMEOUT_MS = 10000;

const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);
const b64url = (buf) => Buffer.from(buf).toString('base64url');
const fail = (message, status = 401) => Object.assign(new Error(message), { status });

export function readConfig(env = process.env) {
    const issuer = (env.OIDC_ISSUER || '').trim();
    const clientId = (env.OIDC_CLIENT_ID || '').trim();
    const redirectUri = (env.OIDC_REDIRECT_URI || '').trim()
        || (env.PUBLIC_URL ? `${env.PUBLIC_URL.replace(/\/+$/, '')}/api/auth/oidc/callback` : '');
    const enabled = Boolean(issuer && clientId && redirectUri);
    const roleMap = {};
    for (const pair of list(env.OIDC_ROLE_MAP)) {
        const [group, role] = pair.split('=').map((s) => s.trim());
        if (group && ROLES.includes(role)) roleMap[group] = role;
    }
    const defaultRole = (env.OIDC_DEFAULT_ROLE || 'viewer').trim();
    return {
        enabled,
        issuer,
        clientId,
        clientSecret: env.OIDC_CLIENT_SECRET || '',
        redirectUri,
        scopes: (env.OIDC_SCOPES || 'openid email profile').trim(),
        providerName: (env.OIDC_PROVIDER_NAME || 'SSO').trim(),
        allowedDomains: list(env.OIDC_ALLOWED_DOMAINS).map((d) => d.toLowerCase()),
        defaultRole: defaultRole === 'none' || ROLES.includes(defaultRole) ? defaultRole : 'viewer',
        roleClaim: (env.OIDC_ROLE_CLAIM || 'groups').trim(),
        roleMap,
        adminEmails: list(env.OIDC_ADMIN_EMAILS).map((e) => e.toLowerCase()),
        autoCreate: env.OIDC_AUTO_CREATE !== 'false',
        // Roles follow the IdP when there is anything to follow.
        syncRoles: Object.keys(roleMap).length > 0 || list(env.OIDC_ADMIN_EMAILS).length > 0,
    };
}

const sameIssuer = (a, b) => String(a).replace(/\/+$/, '') === String(b).replace(/\/+$/, '');

// --- provider metadata ----------------------------------------------------

const cache = { discovery: null, discoveryAt: 0, jwks: null, jwksAt: 0, issuer: null };

async function getJson(url, options = {}) {
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = null; }
    if (!res.ok) {
        const detail = body?.error_description || body?.error || text.slice(0, 200);
        throw fail(`${new URL(url).host} answered ${res.status}: ${detail}`, 502);
    }
    if (!body) throw fail(`${new URL(url).host} did not return JSON`, 502);
    return body;
}

export async function discover(config, now = Date.now()) {
    if (cache.discovery && cache.issuer === config.issuer && now - cache.discoveryAt < CACHE_TTL_MS) return cache.discovery;
    const doc = await getJson(`${config.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`);
    if (!sameIssuer(doc.issuer, config.issuer)) throw fail(`Discovery issuer "${doc.issuer}" does not match OIDC_ISSUER`, 502);
    for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
        if (typeof doc[field] !== 'string') throw fail(`Discovery document has no ${field}`, 502);
    }
    Object.assign(cache, { discovery: doc, discoveryAt: now, issuer: config.issuer, jwks: null, jwksAt: 0 });
    return doc;
}

async function getJwks(doc, { force = false } = {}) {
    if (!force && cache.jwks && Date.now() - cache.jwksAt < CACHE_TTL_MS) return cache.jwks;
    const jwks = await getJson(doc.jwks_uri);
    if (!Array.isArray(jwks.keys)) throw fail('JWKS has no keys', 502);
    Object.assign(cache, { jwks, jwksAt: Date.now() });
    return jwks;
}

export function resetOidcCache() {
    Object.assign(cache, { discovery: null, discoveryAt: 0, jwks: null, jwksAt: 0, issuer: null });
    pending.clear();
}

// --- ID token -------------------------------------------------------------

const ALGS = {
    RS256: { hash: 'sha256', kty: 'RSA' }, RS384: { hash: 'sha384', kty: 'RSA' }, RS512: { hash: 'sha512', kty: 'RSA' },
    PS256: { hash: 'sha256', kty: 'RSA', pss: true }, PS384: { hash: 'sha384', kty: 'RSA', pss: true }, PS512: { hash: 'sha512', kty: 'RSA', pss: true },
    ES256: { hash: 'sha256', kty: 'EC' }, ES384: { hash: 'sha384', kty: 'EC' }, ES512: { hash: 'sha512', kty: 'EC' },
};

function decodePart(part) {
    try {
        return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    } catch {
        throw fail('ID token is not a valid JWT');
    }
}

// Verify a compact JWS ID token. getKeys(forceRefresh) returns a JWKS.
// "none" and HMAC algorithms are refused.
export async function verifyIdToken(idToken, { issuer, clientId, nonce, getKeys, now = Date.now() }) {
    const parts = String(idToken || '').split('.');
    if (parts.length !== 3) throw fail('ID token is not a valid JWT');
    const header = decodePart(parts[0]);
    const claims = decodePart(parts[1]);
    const alg = ALGS[header.alg];
    if (!alg) throw fail(`ID token algorithm "${header.alg}" is not accepted`);

    const pick = (jwks) => jwks.keys.filter((k) => k.kty === alg.kty && (!k.use || k.use === 'sig')
        && (header.kid ? k.kid === header.kid : true));
    let candidates = pick(await getKeys(false));
    if (candidates.length === 0 && header.kid) candidates = pick(await getKeys(true)); // key rotation
    if (candidates.length === 0) throw fail('No signing key in the provider JWKS matches the ID token');

    const data = Buffer.from(`${parts[0]}.${parts[1]}`);
    const signature = Buffer.from(parts[2], 'base64url');
    const ok = candidates.some((jwk) => {
        try {
            const key = createPublicKey({ key: jwk, format: 'jwk' });
            const opts = alg.pss
                ? { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }
                : alg.kty === 'EC' ? { key, dsaEncoding: 'ieee-p1363' } : key;
            return cryptoVerify(alg.hash, data, opts, signature);
        } catch {
            return false;
        }
    });
    if (!ok) throw fail('ID token signature is invalid');

    const nowS = Math.floor(now / 1000);
    if (!sameIssuer(claims.iss, issuer)) throw fail('ID token was issued by a different issuer');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(clientId)) throw fail('ID token is not meant for this client');
    if (aud.length > 1 && claims.azp !== clientId) throw fail('ID token azp does not match this client');
    if (typeof claims.exp !== 'number' || claims.exp < nowS - CLOCK_SKEW_S) throw fail('ID token has expired');
    if (typeof claims.iat === 'number' && claims.iat > nowS + CLOCK_SKEW_S) throw fail('ID token is issued in the future');
    if (!nonce || claims.nonce !== nonce) throw fail('ID token nonce does not match this sign-in');
    if (typeof claims.sub !== 'string' || !claims.sub) throw fail('ID token has no subject');
    return claims;
}

// --- identity -> account -------------------------------------------------------

// Role from claims, or null when the user may not sign in.
export function mapRole(claims, config) {
    const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : '';
    if (email && config.adminEmails.includes(email)) return 'admin';
    const raw = claims[config.roleClaim];
    const groups = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? raw.split(/[\s,]+/) : [];
    const rank = { viewer: 1, operator: 2, admin: 3 };
    let best = null;
    for (const g of groups) {
        const role = config.roleMap[g];
        if (role && (!best || rank[role] > rank[best])) best = role;
    }
    if (best) return best;
    return config.defaultRole === 'none' ? null : config.defaultRole;
}

export function checkDomain(claims, config) {
    if (config.allowedDomains.length === 0) return;
    const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : '';
    const domain = email.includes('@') ? email.split('@').pop() : '';
    if (!domain || !config.allowedDomains.includes(domain)) throw fail('Your email domain is not allowed to sign in here', 403);
    if (claims.email_verified === false) throw fail('Your email address is not verified with the identity provider', 403);
}

function uniqueUsername(base) {
    const clean = String(base || 'user').replace(/[^A-Za-z0-9._@+-]/g, '').slice(0, 90) || 'user';
    const taken = db.prepare('SELECT 1 FROM users WHERE username = ?');
    if (!taken.get(clean)) return clean;
    for (let i = 2; i < 1000; i++) if (!taken.get(`${clean}-${i}`)) return `${clean}-${i}`;
    return `${clean}-${randomBytes(4).toString('hex')}`;
}

// Find or create the account for verified claims. Matched on (issuer, sub)
// only: an existing local account with the same name or email is never taken
// over by SSO.
export async function upsertSsoUser(claims, config) {
    checkDomain(claims, config);
    const role = mapRole(claims, config);
    const existing = db.prepare('SELECT * FROM users WHERE oidc_issuer = ? AND oidc_subject = ?').get(config.issuer, claims.sub);
    const email = typeof claims.email === 'string' ? claims.email : null;
    const displayName = claims.name || claims.preferred_username || email || null;

    if (existing) {
        if (existing.disabled) throw fail('This account is disabled', 403);
        if (config.syncRoles && !role) throw fail('Your identity provider groups do not grant access to this dashboard', 403);
        const nextRole = config.syncRoles ? role : existing.role;
        if (existing.role === 'admin' && nextRole !== 'admin') {
            const others = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?").get(existing.id).n;
            if (others === 0) throw fail('Your identity provider would remove the last admin; sign in with another admin first', 409);
        }
        db.prepare('UPDATE users SET role = ?, email = ?, display_name = ? WHERE id = ?').run(nextRole, email, displayName, existing.id);
        return db.prepare('SELECT * FROM users WHERE id = ?').get(existing.id);
    }

    if (!config.autoCreate) throw fail('No account for you here yet; ask an admin', 403);
    if (!role) throw fail('Your identity provider groups do not grant access to this dashboard', 403);
    // An unusable password: SSO accounts never sign in with one.
    const unusable = await bcrypt.hash(randomBytes(32).toString('hex'), 10);
    const username = uniqueUsername(email || claims.preferred_username || claims.sub);
    const id = db.prepare(`INSERT INTO users (username, password, role, auth_provider, email, display_name, oidc_issuer, oidc_subject)
        VALUES (?, ?, ?, 'oidc', ?, ?, ?, ?)`).run(username, unusable, role, email, displayName, config.issuer, claims.sub).lastInsertRowid;
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

// --- flow ---------------------------------------------------------------------

// state -> { nonce, verifier, createdAt }. In-memory: a sign-in must finish on
// the same dashboard process that started it (fine for a single instance).
const pending = new Map();

function prunePending(now) {
    for (const [state, entry] of pending) if (now - entry.createdAt > STATE_TTL_MS) pending.delete(state);
    while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
}

export async function startLogin(config, now = Date.now()) {
    const doc = await discover(config, now);
    prunePending(now);
    const state = b64url(randomBytes(24));
    const nonce = b64url(randomBytes(24));
    const verifier = b64url(randomBytes(32));
    pending.set(state, { nonce, verifier, createdAt: now });
    const url = new URL(doc.authorization_endpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('redirect_uri', config.redirectUri);
    url.searchParams.set('scope', config.scopes);
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', b64url(createHash('sha256').update(verifier).digest()));
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
}

// Handle the provider's redirect back. Returns the account row.
export async function finishLogin(config, { code, state, error, errorDescription }, now = Date.now()) {
    if (error) throw fail(`The identity provider refused the sign-in: ${errorDescription || error}`);
    const entry = state ? pending.get(state) : null;
    if (!entry) throw fail('This sign-in link has expired or was already used; start again');
    pending.delete(state); // one use only
    if (now - entry.createdAt > STATE_TTL_MS) throw fail('This sign-in took too long; start again');
    if (!code) throw fail('The identity provider did not return a code');

    const doc = await discover(config, now);
    const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: config.redirectUri,
        code_verifier: entry.verifier,
    });
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
    const methods = doc.token_endpoint_auth_methods_supported || ['client_secret_basic'];
    if (config.clientSecret && methods.includes('client_secret_basic')) {
        const enc = (v) => encodeURIComponent(v);
        headers.Authorization = `Basic ${Buffer.from(`${enc(config.clientId)}:${enc(config.clientSecret)}`).toString('base64')}`;
    } else {
        form.set('client_id', config.clientId);
        if (config.clientSecret) form.set('client_secret', config.clientSecret);
    }
    const tokens = await getJson(doc.token_endpoint, { method: 'POST', headers, body: form });
    if (!tokens.id_token) throw fail('The identity provider returned no ID token (is the "openid" scope enabled?)', 502);

    const claims = await verifyIdToken(tokens.id_token, {
        issuer: doc.issuer,
        clientId: config.clientId,
        nonce: entry.nonce,
        getKeys: (force) => getJwks(doc, { force }),
        now,
    });
    return upsertSsoUser(claims, config);
}
