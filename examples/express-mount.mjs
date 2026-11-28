// Mount the dashboard inside an existing Express app.
//
//   DASHBOARD_JWT_SECRET=$(openssl rand -hex 32) \
//   DASHBOARD_ENCRYPTION_KEY=$(openssl rand -hex 16) \
//   node examples/express-mount.mjs
//
// then open http://localhost:4000/ops/queues
// (In your own project: npm install <this package>, and import from it by name.)
import express from 'express';
import { createDashboard } from '../server/package.js';

const app = express();
app.get('/', (req, res) => res.send('Your app. The dashboard is at <a href="/ops/queues">/ops/queues</a>.'));

const dashboard = await createDashboard({
    dataDir: process.env.DASHBOARD_DATA_DIR || './data/embedded',
    jwtSecret: process.env.DASHBOARD_JWT_SECRET,
    encryptionKey: process.env.DASHBOARD_ENCRYPTION_KEY,
    // Anything else from .env.example, e.g. single sign-on:
    // env: { PUBLIC_URL: 'https://app.example.com/ops/queues', OIDC_ISSUER: '...', ... },
});
// Put your own authentication or network restriction in front if you like;
// the dashboard also has its own sign-in, roles and audit log.
app.use('/ops/queues', dashboard);

const port = Number(process.env.PORT) || 4000;
const server = app.listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${port}/ops/queues`));

const shutdown = async () => {
    server.close();
    await dashboard.stop();
    process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
