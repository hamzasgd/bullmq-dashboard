// Run the dashboard inside your own Express app:
//
//   import express from 'express';
//   import { createDashboard } from 'bullmq-dashboard';
//
//   const app = express();
//   const dashboard = await createDashboard({
//       dataDir: './data/bullmq-dashboard',        // its SQLite config DB
//       jwtSecret: process.env.DASHBOARD_JWT_SECRET,
//       encryptionKey: process.env.DASHBOARD_ENCRYPTION_KEY, // exactly 32 chars
//   });
//   app.use('/ops/queues', dashboard);
//   app.listen(3000);
//   // on shutdown: await dashboard.stop();
//
// It is a complete dashboard (its own users, roles, connections, alerts),
// mounted at any path. Mount it once per process: its configuration lives in
// module-level state (one SQLite database, one Redis connection pool).
import path from 'path';
import { mkdirSync } from 'fs';

let created = null;

const INSECURE = new Set([
    'your-super-secret-jwt-key-change-this-in-production',
    'your-32-character-encryption-key-please-change-this',
    'change-me',
    'change-me-to-32-random-characters',
]);

/**
 * @param {object} options
 * @param {string} [options.dataDir]        directory for the config DB (default ./data)
 * @param {string} [options.dbPath]         or the exact SQLite file path
 * @param {string} options.jwtSecret        signs session tokens (or JWT_SECRET env)
 * @param {string} options.encryptionKey    32 characters; encrypts stored Redis/SSH secrets (or ENCRYPTION_KEY env)
 * @param {boolean} [options.background]    run the metrics sampler, alerts and session cleanup (default true)
 * @param {string[]} [options.corsOrigins]  only if the UI is served from another origin
 * @param {Record<string,string>} [options.env] any other setting from .env.example (OIDC_*, METRICS_TOKEN, ...)
 * @returns {Promise<import('express').Express & { stop: () => Promise<void> }>}
 */
export async function createDashboard(options = {}) {
    if (created) throw new Error('createDashboard() was already called in this process; mount the returned app once');

    const jwtSecret = options.jwtSecret ?? process.env.JWT_SECRET;
    const encryptionKey = options.encryptionKey ?? process.env.ENCRYPTION_KEY;
    if (!jwtSecret || INSECURE.has(jwtSecret) || jwtSecret.length < 32) {
        throw new Error('createDashboard: jwtSecret is required, at least 32 characters (openssl rand -hex 32)');
    }
    if (!encryptionKey || INSECURE.has(encryptionKey) || Buffer.from(encryptionKey).length !== 32) {
        throw new Error('createDashboard: encryptionKey is required and must be exactly 32 characters (openssl rand -hex 16)');
    }

    // The dashboard's modules read their settings from process.env when they
    // are first imported, so set them before the dynamic import below.
    const dbPath = options.dbPath || path.join(path.resolve(options.dataDir || 'data'), 'config.db');
    mkdirSync(path.dirname(dbPath), { recursive: true });
    Object.assign(process.env, options.env || {}, {
        DB_PATH: dbPath,
        JWT_SECRET: jwtSecret,
        ENCRYPTION_KEY: encryptionKey,
    });

    const { createApp, startBackgroundServices, stopBackgroundServices } = await import('./app.js');
    const app = createApp({ serveUi: options.serveUi !== false, corsOrigins: options.corsOrigins || false });
    if (options.background !== false) startBackgroundServices({ log: options.log !== false });
    // Closes the config DB too, so this process cannot create another one.
    app.stop = () => stopBackgroundServices();
    created = app;
    return app;
}

export default createDashboard;
