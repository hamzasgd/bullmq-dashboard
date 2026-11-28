# Tech Stack

## Runtime & Module System

- **Node.js 16+**, ES Modules (`"type": "module"` in package.json). Use `import`/`export`, not CommonJS `require`.
- Since `__dirname`/`__filename` aren't available in ESM, derive them with `fileURLToPath(import.meta.url)`.

## Backend

- **Express 4** REST API under `/api`.
- **better-sqlite3** for local config storage (synchronous, prepared-statement API). WAL mode enabled.
- **ioredis** for Redis connections.
- **ssh2** for optional SSH tunnels to remote Redis (`server/services/SshTunnelManager.js`).
- **bullmq** for queue/job operations.
- **jsonwebtoken** for JWT auth, **bcryptjs** for password hashing.
- **dotenv** for environment config.
- Encryption via Node `crypto` (AES-256) in `server/utils/encryption.js`.

## Frontend

- **React 18** with **react-router-dom 6**.
- **Vite 5** build tool with `@vitejs/plugin-react`.
- **axios** and native `fetch` for HTTP; **lucide-react** for icons.
- Plain CSS in `src/styles/index.css` (no CSS framework). Dark-mode / glassmorphism design.
- No TypeScript — the project is plain JS/JSX.

## Common Commands

```bash
npm install            # Install dependencies

npm run dev            # Run backend (nodemon) + frontend (vite) together
npm run server:dev     # Backend only, with auto-reload
npm run client:dev     # Frontend only (Vite dev server)

npm run build          # Build frontend to dist/
npm run preview        # Preview production build
npm start              # Start production server (node server/index.js)

npm run pm2:start      # Build + run as an always-on local service under PM2
npm run pm2:reload     # Rebuild and restart the PM2 service (re-reads ecosystem config)
npm run pm2:status     # PM2 process status
npm run pm2:logs       # Tail PM2 logs
```

- The always-on local instance runs under PM2 (`ecosystem.config.cjs`) on port **18211**,
  bound to `127.0.0.1`, in fork mode with a single instance. See `PM2.md`. Use
  `pm2 start ecosystem.config.cjs` rather than `pm2 restart` when the config changed:
  `--update-env` on `restart` only re-reads the shell environment.

- Frontend dev server runs on Vite (see `vite.config.js`) and proxies `/api` to `http://localhost:3000`.
- Backend listens on `PORT` (default 3000). In production it also serves the built `dist/` as static files.
- There is no configured test runner or linter yet; if adding tests, set up the standard tool for the stack and document it here.

## Environment Variables

Copy `.env.example` to `.env`:

- `PORT` — server port (default 3000)
- `NODE_ENV` — `development` | `production`
- `JWT_SECRET` — secret for signing JWTs (change in production)
- `ENCRYPTION_KEY` — **exactly 32 characters** for AES-256
- `DB_PATH` — SQLite path (default `./data/config.db`)

## Conventions

- 4-space indentation; single quotes; semicolons.
- Services are singleton instances exported as default (`export default new ServiceClass()`).
- Use prepared statements (`db.prepare(...).get/all/run`) for all SQLite access — never string-concatenate SQL.
- Never log or return decrypted Redis passwords or secrets in API responses.
