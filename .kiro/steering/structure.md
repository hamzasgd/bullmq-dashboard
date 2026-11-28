# Project Structure

```
├── server/                 # Backend (Express, ESM)
│   ├── index.js           # App entry: middleware, route mounting, graceful shutdown
│   ├── config/
│   │   └── database.js    # better-sqlite3 setup + schema (tables created on boot)
│   ├── middleware/
│   │   └── auth.js        # JWT auth middleware
│   ├── migrations/        # SQL migrations (currently empty)
│   ├── routes/            # Express routers, one file per resource
│   │   ├── auth.js
│   │   ├── connections.js
│   │   ├── queues.js
│   │   ├── alerts.js
│   │   └── sessions.js
│   ├── services/          # Business logic as singleton classes
│   │   ├── ConnectionManager.js  # Pools/caches ioredis connections
│   │   ├── QueueManager.js       # BullMQ queue/job operations
│   │   └── AlertService.js       # Background monitoring + Slack alerts
│   ├── utils/
│   │   └── encryption.js  # AES-256 encrypt/decrypt for Redis passwords
│   └── sessionManager.js  # Session tracking
├── src/                   # Frontend (React + Vite)
│   ├── main.jsx           # React entry
│   ├── App.jsx            # Router + auth gate (token in localStorage)
│   ├── components/        # React components (pages + UI primitives)
│   ├── pages/             # (reserved; currently empty)
│   ├── styles/
│   │   └── index.css      # Global styles
│   └── utils/
│       ├── api.js         # Central API client (all fetch calls live here)
│       └── dateUtils.js
├── data/                  # SQLite database (auto-created, gitignored)
├── dist/                  # Production frontend build output
├── index.html             # Vite HTML entry
├── vite.config.js         # Vite config + /api proxy
└── package.json
```

## Architectural Patterns

- **Layering (backend)**: `routes` (HTTP + validation) → `services` (logic, Redis/BullMQ) → `config/database.js` (SQLite). Routes stay thin; keep Redis/BullMQ logic in services.
- **Services are singletons**: instantiated once and exported as default. Import and reuse rather than constructing new instances.
- **Connection scoping**: queue/job/alert routes are nested under `connectionId` (e.g. `/api/:connectionId/queues/:name/jobs/:id`). Resolve the connection config, then use `ConnectionManager.getConnection(connectionId, config)`.
- **Auth boundary**: `/api/auth` is public; every other router is mounted behind `authMiddleware` in `server/index.js`.

## Conventions

- **Routes**: one router file per resource, `export default router`. Wrap handlers in try/catch and respond with `res.status(code).json({ error: message })`. Validate required fields and return 400; return 404 for missing records.
- **API responses**: success payloads typically include `{ success: true, message }` or the requested data; errors use `{ error }` (and `{ success: false, error }` for test endpoints).
- **Frontend data access**: all server calls go through `src/utils/api.js`. Add new endpoints there rather than scattering `fetch` calls in components. The shared `fetchWithAuth` wrapper clears the token and redirects to `/login` on 401.
- **Auth token**: JWT stored in `localStorage` under `token`; sent as `Authorization: Bearer <token>`.
- **New DB tables**: add the `CREATE TABLE IF NOT EXISTS` statement to `server/config/database.js`.
