// The dashboard as an Express app: API, Prometheus endpoint and (optionally)
// the built UI. Used by server/index.js (standalone) and server/package.js
// (mounted inside another Express app at any path, e.g. /ops/queues).
//
// Mount-path aware: everything below reads req.dashboardBase (the path the
// app is mounted at, '' when standalone) and req.dashboardPath (the request
// path relative to it), so permissions, SSO redirects and the UI's <base href>
// work the same at / and at /ops/queues.
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import path from 'path';
import { readFileSync, existsSync, statSync } from 'fs';
import { fileURLToPath } from 'url';
import authRoutes from './routes/auth.js';
import connectionRoutes from './routes/connections.js';
import queueRoutes from './routes/queues.js';
import sessionRoutes from './routes/sessions.js';
import alertRoutes from './routes/alerts.js';
import auditRoutes from './routes/audit.js';
import observabilityRoutes from './routes/observability.js';
import userRoutes from './routes/users.js';
import agentRoutes from './routes/agents.js';
import agentRequestRoutes from './routes/agentRequests.js';
import knownCauseRoutes from './routes/knownCauses.js';
import { createMcpRouter } from './mcp/router.js';
import { checkToken as checkMetricsToken, buildMetrics } from './services/PrometheusExporter.js';
import { authMiddleware } from './middleware/auth.js';
import db from './config/database.js';
import alertService from './services/AlertService.js';
import metricsService from './services/MetricsService.js';
import jobHistory from './services/JobHistory.js';
import connectionManager from './services/ConnectionManager.js';
import queueManager from './services/QueueManager.js';
import * as sessionManager from './sessionManager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DIST_DIR = path.join(__dirname, '../dist');

const escapeAttr = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

// index.html with the mount path baked in: <base href> makes the relative
// asset URLs resolve, and the meta tag tells the SPA where its API is. No
// inline script, so the strict CSP stays as is.
function renderIndex(template, base) {
    const tags = `<base href="${escapeAttr(base)}/"><meta name="bullmq-dashboard-base" content="${escapeAttr(base)}">`;
    return template.replace(/<head>/i, `<head>${tags}`);
}

/**
 * @param {object} [options]
 * @param {boolean} [options.serveUi]   serve the built UI from dist/ (needs `npm run build`)
 * @param {string[]|false} [options.corsOrigins]
 */
export function createApp({ serveUi = true, corsOrigins = false } = {}) {
    const app = express();

    // Where this app is mounted, and the path below it. Set first so every
    // route and middleware can rely on them.
    app.use((req, res, next) => {
        req.dashboardBase = req.baseUrl || '';
        req.dashboardPath = req.path;
        next();
    });

    // Security headers, including a strict Content-Security-Policy. The built
    // SPA only loads its own bundled JS/CSS plus Google Fonts, and calls the
    // API on its own origin. No inline scripts or <style> tags are allowed;
    // React's `style={{...}}` props are set through the DOM, which CSP permits.
    app.use(helmet({
        contentSecurityPolicy: {
            useDefaults: false,
            directives: {
                defaultSrc: ["'self'"],
                scriptSrc: ["'self'"],
                scriptSrcAttr: ["'none'"],
                styleSrc: ["'self'", 'https://fonts.googleapis.com'],
                fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
                imgSrc: ["'self'", 'data:'],
                connectSrc: ["'self'"],
                objectSrc: ["'none'"],
                baseUri: ["'self'"],
                formAction: ["'self'"],
                frameAncestors: ["'none'"],
            },
        },
    }));

    // With no origins, no CORS headers are sent and browsers block other origins.
    app.use(cors({ origin: corsOrigins && corsOrigins.length ? corsOrigins : false }));
    app.use(express.json());

    app.get('/api/health', (req, res) => {
        res.json({ status: 'ok', timestamp: new Date().toISOString() });
    });

    // Prometheus scrape endpoint. Off until a token exists (Settings, or the
    // METRICS_TOKEN env var); then requires `Authorization: Bearer <token>`.
    app.get('/metrics', (req, res) => {
        const auth = checkMetricsToken(req.get('authorization'));
        if (auth === 'disabled') return res.status(404).type('text/plain').send('Metrics endpoint is disabled\n');
        if (auth !== 'ok') return res.status(401).set('WWW-Authenticate', 'Bearer').type('text/plain').send('Unauthorized\n');
        try {
            res.type('text/plain; version=0.0.4; charset=utf-8').send(buildMetrics());
        } catch (error) {
            console.error(`[metrics] ${error.message}`);
            res.status(500).type('text/plain').send('Could not build metrics\n');
        }
    });

    // AI agents (Model Context Protocol). Read-only tools, authorised by an
    // agent key created in Settings; see server/mcp/.
    app.use('/mcp', createMcpRouter());

    app.use('/api/auth', authRoutes);
    app.use('/api/sessions', authMiddleware, sessionRoutes);
    app.use('/api/connections', authMiddleware, connectionRoutes);
    app.use('/api/audit-logs', authMiddleware, auditRoutes);
    app.use('/api/users', authMiddleware, userRoutes);
    app.use('/api/agent-keys', authMiddleware, agentRoutes);
    app.use('/api/agent-requests', authMiddleware, agentRequestRoutes);
    app.use('/api', authMiddleware, observabilityRoutes);
    app.use('/api', authMiddleware, queueRoutes);
    app.use('/api', authMiddleware, alertRoutes);
    app.use('/api', authMiddleware, knownCauseRoutes);
    // Unknown API paths are JSON 404s, never the SPA.
    app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

    if (serveUi && existsSync(path.join(DIST_DIR, 'index.html'))) {
        const indexPath = path.join(DIST_DIR, 'index.html');
        // Re-read when the file changes (a rebuild while running), so the
        // page never points at asset hashes that no longer exist.
        let cached = { mtimeMs: -1, html: '' };
        const template = () => {
            const { mtimeMs } = statSync(indexPath);
            if (mtimeMs !== cached.mtimeMs) cached = { mtimeMs, html: readFileSync(indexPath, 'utf8') };
            return cached.html;
        };
        app.use(express.static(DIST_DIR, { index: false }));
        // A missing asset is a 404, never the HTML page (which a browser would
        // refuse as a script and show a blank screen).
        app.use('/assets', (req, res) => res.status(404).type('text/plain').send('Not found\n'));
        app.get('*', (req, res) => {
            res.set('Cache-Control', 'no-store').type('html').send(renderIndex(template(), req.dashboardBase));
        });
    }

    app.use((err, req, res, next) => {
        console.error(err.stack);
        res.status(500).json({ error: 'Something went wrong!' });
    });

    return app;
}

// --- background work ------------------------------------------------------------

const SESSION_CLEANUP_INTERVAL = 60 * 60 * 1000;
let sessionCleanupTimer = null;
let started = false;

// Session cleanup, Redis memory alerts and the per-minute metrics sampler
// (which also drives queue alerts and SLOs). Idempotent.
export function startBackgroundServices({ log = true } = {}) {
    if (started) return;
    started = true;
    sessionManager.cleanupExpiredSessions();
    sessionCleanupTimer = setInterval(() => {
        const removed = sessionManager.cleanupExpiredSessions();
        if (removed > 0 && log) console.log(`🧹 Removed ${removed} expired session(s)`);
    }, SESSION_CLEANUP_INTERVAL);
    sessionCleanupTimer.unref?.();
    alertService.startMonitoring();
    metricsService.start();
    jobHistory.start();
    if (log) console.log('🔔 Alert monitoring and 📈 metrics sampler started');
}

// Stop timers and close every Redis client, SSH tunnel and the config DB.
export async function stopBackgroundServices({ closeDb = true } = {}) {
    alertService.stopMonitoring();
    metricsService.stop();
    jobHistory.stop();
    if (sessionCleanupTimer) clearInterval(sessionCleanupTimer);
    sessionCleanupTimer = null;
    started = false;
    // Queues first: they hold their own Redis clients that ride the SSH
    // tunnels closeAll() tears down.
    await queueManager.closeAll();
    await connectionManager.closeAll();
    if (closeDb && db.open) db.close();
}

export function userCount() {
    return db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
}
