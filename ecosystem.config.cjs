// PM2 process definition for running the dashboard locally as a background
// service. CommonJS (.cjs) on purpose: package.json sets "type": "module",
// and PM2 loads this file with require().
const path = require('path');

module.exports = {
    apps: [
        {
            name: 'bullmq-dashboard',
            script: 'server/index.js',
            cwd: __dirname,

            // Fork with a single instance, not cluster. The server keeps
            // per-process state that must not be duplicated: the SQLite handle,
            // pooled Redis connections, SSH tunnels, the queue-list cache, and
            // the alert/metrics background timers. Two workers would open two
            // sets of tunnels and sample metrics twice.
            exec_mode: 'fork',
            instances: 1,

            // In production the server also serves the built SPA from dist/,
            // so the whole dashboard is available on this one port.
            // Port 18211 deliberately avoids the usual development ports
            // (3000/4000/5000/8000/8080, Vite's 5173) so this always-on service
            // never collides with whatever you're running in a terminal. It's
            // also below macOS's ephemeral range (49152+), so the OS won't hand
            // it to some other process while PM2 is restarting.
            env: {
                NODE_ENV: 'production',
                PORT: 18211,
                // Loopback only. The dashboard stores Redis credentials and SSH
                // keys, so it must not be reachable from the local network.
                HOST: '127.0.0.1',
                // Local-only: refuse browser requests from other origins.
                CORS_ORIGIN: 'http://localhost:18211,http://127.0.0.1:18211',
            },

            autorestart: true,
            max_restarts: 10,
            // Wait a bit before counting a restart as stable, so a crash loop
            // backs off instead of spinning.
            min_uptime: '30s',
            restart_delay: 2000,
            max_memory_restart: '500M',

            // Never watch files here: a restart on every write would drop the
            // SSH tunnels and Redis connections mid-request.
            watch: false,

            // The shutdown handler closes BullMQ queues, Redis clients and SSH
            // tunnels. The 1.6s PM2 default can cut that off.
            kill_timeout: 15000,

            time: true,
            merge_logs: true,
            out_file: path.join(__dirname, 'logs', 'out.log'),
            error_file: path.join(__dirname, 'logs', 'error.log'),
        },
    ],
};
