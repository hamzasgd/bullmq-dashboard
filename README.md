# BullMQ Dashboard

**A self-hosted dashboard for [BullMQ](https://docs.bullmq.io/) that tells you what is wrong, not just how many jobs there are.**

It reads your Redis, works out which queues need attention and why, groups failed jobs by cause, and lets your team (and your AI assistant) look into it safely.

![The queues page: one queue is blocked, one is falling behind, failures are called out in words](docs/screenshots/queues-control.png)

<sub>Screenshots show demo data.</sub>

## Why this one

Most queue dashboards show counters and a job list, and leave the thinking to you. This one does the first pass for you:

- **A sentence, then the numbers.** The page opens with what is happening in plain words: which queue is blocked, which is falling behind, where jobs failed.
- **Blocked queues are detected.** When jobs wait behind one job that has run far longer than is normal for that queue, the dashboard says so and names the job.
- **Failures are grouped by cause.** Ids, numbers, emails and URLs in error messages are collapsed, so 500 failed jobs with one bug are one row.
- **"Why is this queue not moving?" has an answer.** Paused, no workers, lost locks, rate limit, concurrency limit, repeated stalls: checked for you.
- **AI agents can read it, safely.** A built-in [MCP](https://modelcontextprotocol.io) endpoint gives Claude Code, Cursor or your own agent tools to investigate, with private data hidden and every call audited. An agent can never change a queue: at most it asks, and a person approves in the dashboard.

## A tour

### Failures grouped by cause

One row per bug, most frequent first. Retry or remove a whole cause at once.

![Failed jobs grouped into three causes with counts and retry buttons](docs/screenshots/failure-causes.png)

### Why a queue is not moving

![Health findings: the queue is paused and no worker is connected](docs/screenshots/queue-health.png)

The same panel has stored history charts, job schedulers and repeatable jobs (with overdue and vanished runs flagged), deduplication keys, error trends, and a search over job payloads.

### One job, start to finish

Timeline from the queue's event stream, every attempt with its own error and stack trace, `job.log()` lines, lock and stall state, and flow parents and children you can click through.

![Job inspector showing a failed job's timeline](docs/screenshots/job-inspector.png)

### Throughput and backlog

Rates in and out, whether each backlog is shrinking, and when it will clear. Per-minute samples are kept for 7 days and hourly rollups for 90.

![Throughput page with backlog history and per-queue rates](docs/screenshots/throughput.png)

### SLOs with error budgets

"For this queue, p95 wait stays under 5 s for 99% of the last 24 hours." Tracks the error budget and last-hour burn rate, and notifies Slack or a webhook when an objective is at risk, breached or recovered.

![Three service-level objectives, one of them breached](docs/screenshots/slos.png)

### Three looks

Pick one in Settings. Each is a full design, not a colour swap. **Control room** (the first picture on this page) is dark and dense, for many queues on one screen.

**Briefing** reads like a morning report.

![Briefing look: light, editorial, the summary as a headline](docs/screenshots/queues-briefing.png)

**Flow map** draws queues as pipes: a wider pipe means more jobs a minute, a filled pipe means jobs inside.

![Flow map look: each queue drawn as a pipe](docs/screenshots/queues-flow.png)

## Features

**See**
- Every queue's state (keeping up, falling behind, blocked, stalled, paused, idle), backlog and rates, with a one-hour sparkline
- Job inspector: timeline, attempts, logs, flows, data
- Job Finder: locate a job by id across every queue
- Throughput, backlog history and ETA; per-queue metric history
- Redis memory, clients and operations

**Diagnose**
- Failure causes and error trends (new and rising causes)
- Known causes: write down what a failure means, what to do and a link to the fix. The note comes back whenever that error does, on one queue, on a pattern of queues or on every queue, and its verdict replaces the guessed retry advice
- Retry advice on every failure cause and failed job: "unlikely to help" when the worker marked the failure permanent (`UnrecoverableError`), the error kind repeats, or every automatic retry already failed; "may help" when it looks temporary. Retrying a flagged cause asks first
- Jobs by field: count jobs by any field of their data (which tenant sent how many, how many failed, the usual run time), from a job history the dashboard keeps itself, so the numbers stay after Redis removes the jobs
- Queue health: why jobs are not moving
- Duplicate and ordering check for webhook-style queues
- Schedulers, deduplication keys, payload search

**Act**
- Retry, remove, promote, reschedule, edit and copy jobs, one by one or by failure cause
- Pause, resume, clean and empty queues; set global concurrency and rate limits

**Watch**
- SLOs with error budgets and burn rate
- Slack alerts for backlog, failure rate, growth, stalled queues, missing workers and Redis memory
- Prometheus `/metrics`, served from stored samples so scrapes never touch Redis

**Share safely**
- Roles (viewer, operator, admin) and read-only connections
- Single sign-on with any OpenID Connect provider
- Audit log of every change and every AI-agent call
- MCP endpoint for AI agents: read-only tools with private fields hidden, and an Approvals page where a person decides on anything an agent asks to change

**Connect to anything**
- Several Redis servers, TLS, SSH tunnels
- Any BullMQ key prefix; "Test connection" finds which prefixes hold queues
- Runs standalone, in Docker, or mounted inside your own Express app

## Quick start

Needs Node.js 20 or newer.

```bash
git clone https://github.com/hamzasgd/bullmq-dashboard.git
cd bullmq-dashboard
npm install
cp .env.example .env
```

Put real secrets in `.env`:

```bash
node -e "console.log('JWT_SECRET=' + require('crypto').randomBytes(48).toString('base64url'))"
node -e "console.log('ENCRYPTION_KEY=' + require('crypto').randomBytes(16).toString('hex'))"
```

`ENCRYPTION_KEY` must be exactly 32 characters. Never change it after saving connections: stored Redis and SSH passwords are encrypted with it.

```bash
npm run dev
```

Open http://localhost:5174, create the first account (it becomes the admin; registration then closes), and add a Redis connection. **Test** checks it and lists every key prefix that holds BullMQ queues.

### Docker

```bash
export JWT_SECRET=$(openssl rand -hex 32)
export ENCRYPTION_KEY=$(openssl rand -hex 16)   # exactly 32 characters; keep it stable
docker compose up -d
```

Then open http://localhost:3000. The port is published on `127.0.0.1` only; the config database lives in the `dashboard-data` volume. Add `--profile with-redis` to also start a throwaway Redis (connect to host `redis`), and use host `host.docker.internal` to reach a Redis running on the machine itself.

### Production without Docker

```bash
npm run build
NODE_ENV=production npm start
```

Then open http://localhost:3000. The server binds `127.0.0.1` by default, because the dashboard holds Redis credentials and can empty queues. Set `HOST=0.0.0.0` only behind a VPN, firewall or authenticating proxy, and serve it over HTTPS. To keep it running under PM2, see [PM2.md](./PM2.md).

### Inside your own Express app

The dashboard can be mounted at any path of an existing Express app instead of running as its own server:

```js
import express from 'express';
import { createDashboard } from 'bullmq-dashboard';

const app = express();
const dashboard = await createDashboard({
    dataDir: './data/bullmq-dashboard',               // its SQLite config DB
    jwtSecret: process.env.DASHBOARD_JWT_SECRET,       // 32+ characters
    encryptionKey: process.env.DASHBOARD_ENCRYPTION_KEY, // exactly 32 characters
    // env: { PUBLIC_URL: 'https://app.example.com/ops/queues', OIDC_ISSUER: '...' },
});
app.use('/ops/queues', dashboard);
app.listen(3000);
// on shutdown: await dashboard.stop();
```

It is the complete dashboard under that path (UI, API, `/ops/queues/metrics`, its own users, roles and audit log); links, sign-in and SSO redirects follow the mount path. Mount it once per process. The package is not published to npm yet. Run `npm pack` in this repository (it builds the UI first) and install the tarball in your app: `npm install ./bullmq-dashboard-1.0.0.tgz`. See `examples/express-mount.mjs`.

## AI agents (MCP)

![Settings panel listing two agent keys](docs/screenshots/ai-agents.png)

AI assistants (Claude Code, Cursor, VS Code, your own agent) can read your queues through the dashboard's [Model Context Protocol](https://modelcontextprotocol.io) endpoint, `POST /mcp`. **An agent can never change anything by itself**: there is no tool that retries, removes or pauses. A key can optionally be allowed to *ask* for such an action, and a person approves or rejects each request on the **Approvals** page (see below).

1. As an admin, open **Settings → AI agents** and create a key. You can limit it to some connections and give it an expiry. The key (`bma_…`) is shown once and stored only as a hash.
2. Point your MCP client at `https://<your-host>/mcp` with the key as a Bearer token:

```bash
claude mcp add --transport http queues https://<your-host>/mcp --header "Authorization: Bearer bma_..."
```

```json
{ "mcpServers": { "queues": { "url": "https://<your-host>/mcp", "headers": { "Authorization": "Bearer bma_..." } } } }
```

The tools answer questions rather than hand over raw job lists:

| Tool | Answers |
|---|---|
| `list_connections` | which connections this key may read |
| `queue_overview` | every queue's state, backlog and rates; which queues need attention and why (including a queue blocked behind one stuck job) |
| `failure_causes` | failed jobs grouped by cause, most frequent first, each with advice on whether a retry will help and the note your team saved about it |
| `failure_trends` | when a failure started and whether it is still happening |
| `queue_health` | why a queue is not moving (paused, no workers, lost locks, limits, stalls) |
| `get_job`, `get_job_logs`, `find_job` | one job: attempts, errors, timeline, payload, logs |
| `slo_status` | whether each queue meets its objectives |
| `request_action`, `get_request` | only for keys allowed to ask: file a request for a person to approve, and check its outcome |

### Approvals: agents ask, a person decides

Tick **May ask for actions** when creating a key and the agent gets one more ability: `request_action`. It can ask to retry or delete up to 100 named jobs, or to pause or resume a queue, and must say why.

- **Asking changes nothing.** The request waits on the **Approvals** page (the sidebar shows how many are waiting) and expires after 24 hours.
- **You see facts, not the agent's story.** The dashboard reads the jobs itself: how many exist, how many are failed, which failure causes, and whether a retry is unlikely to help. The agent's reason is shown separately, labelled as its own words.
- **Approving runs exactly what was stored, once.** Two people approving at the same moment run it once. Operators and admins can decide; a read-only connection cannot be acted on.
- **Everything is in the audit log**: who asked, who approved or rejected, and the outcome.

This is deliberately inside the dashboard. Many AI clients run tools without asking their user, so an approval step on the client side cannot be relied on.

What protects you:

- **Private data is hidden.** In job payloads, fields named like emails, phones, names, addresses, notes, tokens and passwords are replaced with `[hidden]`; emails and credentials inside error messages and logs are masked. Ids, amounts and statuses stay visible.
- **Payloads are untrusted.** Text in a job (an order note, say) may be written to look like instructions. Free-text fields are hidden, and every result that carries job data says it is data, not instructions.
- **Every tool call is in the audit log** (`agent.tool`, with the key's name, the tool, the queue and the outcome).
- A key can be revoked at once, a revoked or expired key gets `401`, and a key limited to some connections cannot tell whether other connections exist.
- Requests from a browser page on another origin are refused; set `MCP_ALLOWED_ORIGINS` (comma-separated) to allow specific ones.

The endpoint speaks MCP `2026-07-28` (stateless) and the older `initialize` handshake, over Streamable HTTP with plain JSON responses.

## Security

### Roles and read-only connections

| Role | Can |
|---|---|
| **viewer** | see every connection, queue, job, metric and SLO; change nothing |
| **operator** | also retry, remove, promote, reschedule, edit and copy jobs; pause, resume, clean and empty queues; release dedup ids, remove schedulers |
| **admin** | also manage connections, alert and SLO settings, queue profiles and global limits, users, the audit log and the Prometheus token |

The first account is an admin; admins add more under **Users**. Users that existed before roles were added are admins.

Tick **Read-only** on a connection to block every change to that Redis from the dashboard, for every role including admins (useful for production you only want to watch). It is enforced twice: in the request policy and inside the services that write to Redis.

Every API route is listed in `server/security/policy.js` with the lowest role allowed to call it; a route missing from the list is admin-only, and a test fails until it is added.

### Single sign-on (OIDC)

Works with any OpenID Connect provider (Google, Microsoft Entra ID, Okta, Auth0, Keycloak, Authentik...). Register the dashboard as a web application with redirect URI `https://<your-host>/api/auth/oidc/callback`, then set:

```bash
PUBLIC_URL=https://dashboard.example.com      # or OIDC_REDIRECT_URI=<full callback URL>
OIDC_ISSUER=https://accounts.example.com
OIDC_CLIENT_ID=...
OIDC_CLIENT_SECRET=...
OIDC_PROVIDER_NAME="Acme SSO"                 # button label
OIDC_ALLOWED_DOMAINS=example.com              # optional email-domain allowlist
OIDC_DEFAULT_ROLE=viewer                      # viewer | operator | admin | none
OIDC_ROLE_CLAIM=groups                        # claim with groups/roles
OIDC_ROLE_MAP="platform=admin,oncall=operator"
OIDC_ADMIN_EMAILS=you@example.com
# AUTH_PASSWORD_LOGIN=false                   # hide the password form
```

Sign-in uses the authorization code flow with PKCE, `state` and `nonce`; the ID token's signature is verified against the provider's JWKS. Accounts are matched on issuer + subject and created on first sign-in (`OIDC_AUTO_CREATE=false` to require an existing account); an SSO login never takes over an existing password account. With `OIDC_ROLE_MAP` or `OIDC_ADMIN_EMAILS` set, SSO users' roles follow the identity provider at every sign-in; otherwise they start at `OIDC_DEFAULT_ROLE` and admins manage them on the Users page. Pending sign-ins are kept in memory, so run one dashboard instance (or sticky sessions).

### How secrets and sessions are handled

- Redis passwords are encrypted using AES-256-GCM before storage
- Encryption key must be exactly 32 characters
- User passwords are hashed with bcrypt (10 rounds)
- JWT tokens with 24-hour expiration, tied to a revocable session
- All API endpoints (except login/register and the SSO redirects) require authentication
- The user's role and account status are read from the database on every request, so a role change or a disabled account applies immediately
- Tokens stored in localStorage on client

## Using it

### Job inspector and job actions

- **View Jobs**: Click on different states (waiting, active, completed, failed, delayed)
- **Job inspector**: Click a job ID (or "Inspect" in Job Finder and the all-queues view). Tabs:
  - *Timeline*: what BullMQ recorded in `<prefix>:<queue>:events` for the job. The stream is capped (10,000 events by default), so older jobs may only have the job's own timestamps; the inspector says when history was trimmed.
  - *Attempts*: one row per attempt. Retried attempts emit no reason in the stream, so their errors come from the job's stored stack traces (kept up to the job's `stackTraceLimit`).
  - *Logs*: lines written with `job.log()`, newest last, with older pages on demand.
  - *Flow*: parent chain and children (completed, pending, failed, failed-and-ignored) with return values; click one to open it.
  - *Data*: data, return value and options; data can be edited while the job is not active.
- **Retry**: failed or completed jobs
- **Delayed jobs**: run now, or reschedule a number of minutes from now
- **Add copy**: re-enqueue the same name, data and options as a new job
- **Remove Jobs**: delete individual jobs, and their flow children unless you untick "with children"
- **Clean Queues**: Bulk remove completed or failed jobs

### Duplicate and ordering check

Open a queue's throughput details and use **Scan** to sample its pending and failed jobs. It reports:

- **Duplicates**: jobs that share a duplicate key (by default, byte-identical payloads)
- **Several jobs for one entity**: jobs about the same thing queued together, with a field-level diff of what changed between them

**Profile** chooses which job fields those checks read. Paths are dotted paths into the job's data (`user.id`), plus two special values: `@name` (the job name) and `@data` (a hash of the whole payload). With no saved profile, the dashboard samples the queue and picks a preset: **Shopify webhook** for jobs shaped like `{ webhookId, webhookTopic, payload }`, otherwise **Generic**.

**Columns from the job data.** The job list shows no payload field by default. An admin can pick up to 4 fields per queue (dotted paths such as `tenant` or `customer.id`) and they show as columns for everyone. The picker offers fields it finds in the jobs on the page.

### Jobs by field (saved job history)

![Jobs counted by tenant, with completed, failed and usual run time](docs/screenshots/jobs-by-field.png)

Turn it on per queue (admin, on the queue page) and choose how many days to keep: 1, 7, 30 or 90. It is off by default.

When it is on, the dashboard keeps one small record per job in its own SQLite file: the id, the name, the fields picked as columns for that queue, the times, the result and the error text with e-mail addresses, ids and links replaced. The whole payload is not saved. The record stays after Redis removes the job, so a queue with `removeOnComplete` still gets full counts. You can count by any picked field or by the job name, over the last hour up to the days you keep, and open a value to see its jobs.

Nothing changes in the app that creates the jobs, and nothing is written to its Redis. The dashboard listens to the queue's BullMQ events stream and reads each job once when it is added.

What it cannot do:

- **Very fast jobs.** A job that is added, run and removed before the dashboard reads it is still counted, but has no field value. A job that fails stays in Redis, so failed jobs get their fields even then. Measured on a local Redis with 500 jobs each: none lost at 10 ms per job, 2 lost at 2 ms, 147 lost for jobs that do no work at all. The distance to Redis sets the limit: with the dashboard on a laptop and Redis in another region, jobs that were deleted 16 to 130 ms after they started were almost all missed, while queues that keep finished jobs for a while lost none. If that is your case, run the dashboard near Redis, or keep finished jobs briefly in the app (`removeOnComplete: { age: 60 }`). The page says how many jobs have no value.
- **While the dashboard is off.** BullMQ keeps about the last 10,000 events per queue. After a short stop the dashboard catches up; after a long stop on a busy queue some jobs are missed, and the page says so.
- **Size.** At most 200,000 records per queue (`JOB_HISTORY_MAX_ROWS`), oldest deleted first. It is built for small and medium queues, not for hundreds of jobs a second.
- **Fields are saved from the moment you pick them.** Older records keep what was picked then.

The picked values are stored in the dashboard's database, so pick fields you are allowed to keep there. "Delete records" removes them for a queue at once. They are not exposed on `/metrics` or to AI agents.

## Configuration

Everything is set with environment variables; [.env.example](./.env.example) lists them all with comments.

| Variable | What it does |
|---|---|
| `JWT_SECRET`, `ENCRYPTION_KEY` | Required. Placeholders are rejected at startup in production |
| `PORT`, `HOST` | Where the server listens (default `127.0.0.1:3000`) |
| `DB_PATH` | The SQLite file with users, connections, samples and the audit log (default `./data/config.db`) |
| `CORS_ORIGIN` | Only if the UI is served from a different origin than the API |
| `METRICS_TOKEN` | Fixed token for Prometheus `/metrics`; otherwise create one in Settings |
| `METRICS_HOURLY_RETENTION_DAYS` | How long hourly rollups are kept (default 90) |
| `JOB_HISTORY_MAX_ROWS` | Most saved job records per queue (default 200000) |
| `MCP_ALLOWED_ORIGINS` | Browser origins allowed to call `/mcp` |
| `OIDC_*`, `PUBLIC_URL`, `AUTH_PASSWORD_LOGIN` | Single sign-on, see above |

## Development

| Command | What it does |
|---|---|
| `npm run dev` | API on port 3000 and the UI on port 5174, both with reload |
| `npm test` | All tests. The Redis ones use `REDIS_TEST_URL` (default `redis://127.0.0.1:6379/15`) and skip without it |
| `npm run test:unit` | Fast pure tests only |
| `npm run build` | Build the UI into `dist/` |

The layout, the rules that are easy to break, and what to check before a change is done are in [AGENTS.md](./AGENTS.md). It is written for coding agents and works just as well for people.

```
server/     Express API, queue services, the MCP endpoint, tests
src/        React UI
public/     Static files served as is
docs/       Screenshots
data/       Local SQLite database (created on first run, never committed)
```

## API reference

### Authentication

- `POST /api/auth/register` - Register first user
- `POST /api/auth/login` - Login (rate limited)
- `POST /api/auth/logout` - Invalidate the current session
- `POST /api/auth/change-password` - Change password (password accounts)
- `GET /api/auth/me` - The signed-in user and role
- `GET /api/auth/options` - Public: whether password and SSO sign-in are offered
- `GET /api/auth/oidc/login`, `GET /api/auth/oidc/callback` - Single sign-on redirects

### Users (admin)

- `GET /api/users`, `POST /api/users` (`{ username, password, role }`), `PUT /api/users/:id` (`{ role?, disabled?, password? }`), `DELETE /api/users/:id`. There is always at least one active admin; disabling a user or setting their password ends their sessions.

### Agent keys (admin) and MCP

- `GET /api/agent-keys`, `POST /api/agent-keys` (`{ name, connectionIds?, expiresInDays?, scope?: 'read' | 'propose' }`, returns the key once), `DELETE /api/agent-keys/:id` (revoke)
- `GET /api/agent-requests` (`?status=pending`), `GET /api/agent-requests/count`, `POST /api/agent-requests/:id/approve`, `POST /api/agent-requests/:id/reject` (operator) - what agents asked for, and the decision
- `POST /mcp` - Model Context Protocol endpoint for AI agents; `Authorization: Bearer <agent key>`

### Known causes

- `GET /api/:connectionId/known-causes` - notes about failure causes
- `POST /api/:connectionId/known-causes` (operator; `{ causeKey, queuePattern, title, explanation?, action?: 'retry' | 'no-retry' | 'clean' | 'investigate', link? }`) - save, or replace the note for the same queue pattern and cause
- `DELETE /api/:connectionId/known-causes/:noteId` (operator)

### Audit Logs

- `GET /api/audit-logs` - List recent audit log entries (auth required)

### Connections

- `GET /api/connections` - List all connections
- `POST /api/connections` - Create connection
- `PUT /api/connections/:id` - Update connection
- `DELETE /api/connections/:id` - Delete connection
- `POST /api/connections/:id/test` - Test connection; also returns the key prefixes that hold BullMQ queues
- `POST /api/connections/test` - Test an unsaved connection config (same response)

### Queues

- `GET /api/:connectionId/queues` - List queues
- `GET /api/:connectionId/queues/:name` - Queue details
- `GET /api/:connectionId/queues/:name/jobs` - List jobs
- `POST /api/:connectionId/queues/:name/pause` - Pause queue
- `POST /api/:connectionId/queues/:name/resume` - Resume queue
- `POST /api/:connectionId/queues/:name/clean` - Clean queue
- `GET /api/:connectionId/queues/:name/duplicates` - Duplicate & ordering scan
- `POST /api/:connectionId/queues/:name/payload-diff` - Diff the payloads of the given job ids
- `GET|PUT|DELETE /api/:connectionId/queues/:name/profile` - Read, save or reset the queue's diagnostic profile
- `GET /api/:connectionId/queues/:name/job-history?field=&hours=` - Jobs counted by one field's values, from the saved history
- `GET /api/:connectionId/queues/:name/job-history/jobs?field=&value=&hours=&status=` - Saved job records behind one value
- `DELETE /api/:connectionId/queues/:name/job-history` - Delete the saved records of a queue (admin)

### Metrics, SLOs and Prometheus

- `GET /api/:connectionId/queues/:name/metrics?hours=24` - Queue history; up to 168h from per-minute samples, longer from hourly rollups
- `GET|POST /api/:connectionId/slos`, `PUT|DELETE /api/:connectionId/slos/:id` - SLO rules with per-queue status and recent transitions. Body: `{ "name", "queueName" ("*" = every queue), "metric", "threshold", "objective", "windowHours", "notifySlack", "webhookUrl", "enabled" }`. Metrics: `wait_p95_ms`, `duration_p95_ms`, `failure_rate_pct`, `backlog`, `processed_per_min` and `workers` (the last two only count while the queue has a backlog)
- `POST /api/:connectionId/slos/:id/test` - Send a test notification
- `GET /api/metrics-endpoint`, `POST|DELETE /api/metrics-endpoint/token` - Status, create/rotate (the token is shown once; only its hash is stored), disable
- `GET /metrics` - Prometheus text format; `Authorization: Bearer <token>`. 404 while disabled

SLO status: **at-risk** at 75% of the error budget used, or when the last hour alone spent at least 5% of the window's budget (and at least twice the sustainable rate); **breached** at 100%; **no data** with fewer than 5 samples (idle queues are not sampled). The webhook receives `{ type: "slo.transition", connection, rule, queue, from, to, attainedPct, budgetUsed, burnRate1h, currentValue, at }`.

```yaml
scrape_configs:
  - job_name: bullmq-dashboard
    scrape_interval: 60s
    metrics_path: /metrics
    authorization:
      type: Bearer
      credentials: <token>
    static_configs:
      - targets: ['dashboard.example.com']
```

### Queue debugging

- `GET /api/:connectionId/queues/:name/health` - Findings, active-job locks, stalls, limits, workers
- `PUT /api/:connectionId/queues/:name/limits` - `{ "concurrency": 5, "rateLimit": { "max": 100, "durationMs": 60000 } }`; `null` removes one
- `DELETE /api/:connectionId/queues/:name/rate-limit-window` - Reset the current rate-limit window
- `GET /api/:connectionId/queues/:name/schedulers` / `DELETE .../schedulers/:key` - List / remove job schedulers
- `GET /api/:connectionId/queues/:name/dedup` / `DELETE .../dedup/:id` - List / release deduplication ids
- `GET /api/:connectionId/queues/:name/failure-trends?hours=24&buckets=24` - Failures over time by cause
- `POST /api/:connectionId/queues/:name/payload-search` - `{ "path": "user.id", "op": "eq", "value": "7", "states": ["failed"] }`; ops: eq, neq, contains, starts, gt, lt, exists, missing

Reads are bounded (entries scanned and time), and say when a result is partial. Failure trends and search only see jobs still stored in Redis.

### Jobs

- `GET /api/:connectionId/queues/:name/jobs/:id` - Job details
- `GET /api/:connectionId/queues/:name/jobs/:id/inspect` - State, lock, due time, timeline and attempts
- `GET /api/:connectionId/queues/:name/jobs/:id/logs?start=&limit=&tail=1` - `job.log()` lines
- `GET /api/:connectionId/queues/:name/jobs/:id/flow` - Parent chain and children
- `POST /api/:connectionId/queues/:name/jobs/:id/retry` - Retry a failed or completed job (409 otherwise)
- `POST /api/:connectionId/queues/:name/jobs/:id/promote` - Promote job
- `POST /api/:connectionId/queues/:name/jobs/:id/delay` - Reschedule a delayed job: `{ "delayMs": 60000 }`
- `PUT /api/:connectionId/queues/:name/jobs/:id/data` - Replace job data: `{ "data": ... }` (409 while active)
- `POST /api/:connectionId/queues/:name/jobs/:id/duplicate` - Add a copy as a new job
- `DELETE /api/:connectionId/queues/:name/jobs/:id?removeChildren=false` - Remove job (children too unless `false`)

## Roadmap

What is planned next, and why it waits, is in [ROADMAP.md](./ROADMAP.md).

## License

[MIT](./LICENSE)

## Built with

[BullMQ](https://docs.bullmq.io/) · [Express](https://expressjs.com/) · [React](https://react.dev/) · [ioredis](https://github.com/luin/ioredis) · [better-sqlite3](https://github.com/WiseLibs/better-sqlite3)
