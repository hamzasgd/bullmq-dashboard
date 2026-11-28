// Standalone server: `npm start` / `npm run dev` / Docker. To run the
// dashboard inside your own Express app instead, see server/package.js.
import 'dotenv/config';
import { validateSecrets } from './config/secrets.js';
import { createApp, startBackgroundServices, stopBackgroundServices, userCount } from './app.js';

// Fail fast on insecure configuration (throws in production).
validateSecrets();

const PORT = process.env.PORT || 3000;

// CORS. The SPA calls the API on its own origin (served from dist/ in
// production, proxied by Vite in development), so no cross-origin access is
// needed by default: with CORS_ORIGIN unset, no CORS headers are sent and
// browsers block every other origin. Set CORS_ORIGIN (comma-separated) only if
// the UI is hosted on a different origin from the API.
const corsOrigins = process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean)
    : false;

// The built UI is served in production; in development Vite serves it.
const app = createApp({ serveUi: process.env.NODE_ENV === 'production', corsOrigins });

// Graceful shutdown
let shuttingDown = false;
async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received, closing connections...`);
    try {
        await stopBackgroundServices();
    } catch (error) {
        console.error('Error during shutdown:', error.message);
    } finally {
        process.exit(0);
    }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Which interface to bind. Defaults to loopback: the dashboard holds Redis
// credentials and SSH keys and can empty queues, so it must not be reachable
// from the network unless you opt in with HOST=0.0.0.0 (or a specific address)
// and put real network protection in front of it.
const HOST = process.env.HOST || '127.0.0.1';

app.listen(PORT, HOST, () => {
    console.log(`🚀 BullMQ Dashboard server running on http://${HOST}:${PORT}`);
    console.log(`📊 Environment: ${process.env.NODE_ENV || 'development'}`);
    console.log(`🔌 Bound to: ${HOST}${HOST === '127.0.0.1' || HOST === '::1' ? ' (this machine only)' : ' (reachable from the network)'}`);
    console.log(`🌐 CORS: ${corsOrigins ? corsOrigins.join(', ') : 'same-origin only'}`);
    if (userCount() === 0) {
        console.log('⚠️  No users found. Open the dashboard to create the first (admin) account');
    }
    startBackgroundServices();
});
