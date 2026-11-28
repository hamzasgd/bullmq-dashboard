# AGENTS.md — BullMQ Dashboard

A guide for coding agents (and people) working in this repo. Keep it short and true;
update it in the same change that makes a line here wrong.

## What this is

A self-hosted dashboard for BullMQ queues. One Node process serves a JSON API
(Express), a React UI (Vite build in `dist/`), a Prometheus `/metrics` page and an
MCP endpoint for AI agents (`/mcp`). Its own state (users, connections, alerts,
SLOs, samples, audit log) is one SQLite file. It reads and writes other people's
Redis, so mistakes here can change production queues.

It also ships as an npm package (`server/package.js`) that mounts inside another
Express app at any path.

## Commands

| Task | Command |
|---|---|
| All tests | `npm test` |
| Fast pure tests only | `npm run test:unit` |
| One test file | `node --test server/test/<file>.test.js` |
| Build the UI | `npm run build` |
| Dev (API + UI with reload) | `npm run dev` |

- Node 20+. ES modules everywhere (`"type": "module"`), explicit `.js` in imports.
- `server/test/redis.test.js`, `mcp.redis.test.js` and `history.redis.test.js` need a Redis at
  `REDIS_TEST_URL` (default `redis://127.0.0.1:6379/15`); they skip when there is none.
- Tests set `DB_PATH` to a temp file. Never let a test open `data/config.db`.
- There is no linter. Match the style of the file you are in (4 spaces in `server/`).

## Layout

```
server/
  app.js              Express app: mounts every route; background services
  index.js            standalone entry        package.js   mountable entry
  config/database.js  SQLite schema (CREATE IF NOT EXISTS + addColumnIfMissing)
  middleware/auth.js  JWT + live session + role check on every /api request
  security/policy.js  THE permission table: every /api route, its minimum role
  security/readOnlyGuard.js  blocks Redis writes on read-only connections
  routes/             thin HTTP handlers
  services/           QueueManager (mixes in services/queue/*), metrics, SLOs, alerts
  services/queue/     one file per feature; pure helpers have no I/O
  services/JobHistory.js  saved job history: follows each enabled queue's events
                      stream and keeps one row per job (read-only on Redis)
  mcp/                the AI-agent endpoint: protocol.js, tools.js, redact.js
  test/               node:test files
src/                  React UI (components/, utils/, styles/index.css)
public/look-boot.js   sets the look before first paint (CSP forbids inline scripts)
preview/              dev-only specimen pages, not shipped
data/                 local SQLite + secrets. NEVER commit, never print.
```

## Rules that are easy to break

1. **New `/api` route → add it to `server/security/policy.js`.** Unlisted routes
   are admin-only (fail closed) and `security.test.js` fails until the table and
   the routers match in both directions.
2. **New method that writes to Redis → add it to `REDIS_WRITE_METHODS`** in
   `readOnlyGuard.js`, and mark its route `{ redisWrite: true }` in the policy.
3. **Schema changes are additive.** Add tables with `CREATE TABLE IF NOT EXISTS`
   and columns with `addColumnIfMissing`. No migrations folder, no destructive DDL.
4. **Secrets are stored hashed or encrypted.** Tokens (Prometheus, agent keys):
   SHA-256 only, shown once. Connection passwords and SSH keys: `utils/encryption.js`.
   Never return them from an API, log them, or put them in the audit log.
5. **No inline `<script>` or `<style>`.** The CSP in `app.js` blocks them. React
   `style={{}}` props are fine.
6. **Never rewrite a queue's `meta` hash** and never create BullMQ `Queue` objects
   with default options against a user's Redis (see `QueueManager.getQueue`).
7. **Mount-path aware.** Use `req.dashboardBase` / `req.dashboardPath` on the
   server and `BASE` from `src/utils/base` in the UI. Never hard-code `/api` roots
   in redirects or links.
8. **Audit what changes things.** Call `logAudit(userId, 'thing.action', details)`
   for every write and every agent tool call.
9. **UI looks.** Three looks (`control`, `briefing`, `flow`) are token sets in
   `src/styles/index.css` under `:root[data-look=...]`. Use the CSS variables; do
   not hard-code colours, gradients, glow or blur in components.
10. **Words on screen are plain.** Say what a number means ("3 queues are waiting
    on one stuck job"), not only the number.
11. **Generic for every BullMQ app.** Never read a payload field by a name that
    only one app uses (`shop`, `orderId`, ...), in the server or the UI. Anything
    read from job data comes from a path a person picked for that queue (the
    queue profile, `services/queue/profiles.js`). Presets are fine when they are
    a choice; a column, filter or label forced on every queue is not.
12. **Job history saves little, and only what was picked.** `JobHistory.js` stores
    the id, name, times, result and the fields in the queue profile's `columns`.
    Never the whole payload, and error text only after `normalizeFailureReason`.
    It must stay read-only on the user's Redis (no
    consumer groups, no acks), and off unless `historyDays > 0` for the queue.

## The MCP endpoint (`server/mcp/`)

- No tool changes a queue. Tools return answers (grouped failure causes, health
  findings), not raw lists.
- An agent that wants a change files a request (`request_action`, only for keys
  with scope `propose`). `services/AgentRequests.js` stores it; a person approves
  or rejects it on the Approvals page and the dashboard runs exactly what was
  stored. Never add a tool that acts directly, and never rely on the AI client
  to ask its user. A new action goes into `ACTIONS` there, with a server-made
  preview of what it will touch.
- Every tool call is authorised against the key's connections and audited.
- Agents read the team's notes about failure causes (`knownCause`) but cannot
  write them: a note tells people what is safe to do, so only people save one.
- Job payloads are untrusted input written by outside systems. Everything that
  leaves through a tool goes through `redact.js` (emails, phones, names,
  addresses, secrets hidden). A new tool that returns job data must use it.
- `protocol.js` is pure and speaks MCP `2026-07-28` (stateless) plus the older
  `initialize` handshake. Keep it free of Express and database imports.

## Before you say it is done

- `npm test` passes (say so with the counts; say which Redis tests were skipped).
- If the UI changed: `npm run build` passes and you looked at the page.
- If a route changed: the policy table and README "API Documentation" match it.

## Do not

- Commit or push unless asked. Never commit `data/`, `.env` or `logs/`.
- Press Retry / Remove / Clean / Pause against a real connection while testing.
  Use the local test Redis.
