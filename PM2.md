# Running the dashboard locally with PM2

This project runs as a single always-on background service on this machine, managed by
[PM2](https://pm2.keymetrics.io/). PM2 keeps it alive across crashes and lets you check
logs and status without leaving a terminal window open.

Process definition: [`ecosystem.config.cjs`](./ecosystem.config.cjs).

## At a glance

| | |
|---|---|
| URL | <http://localhost:18211> |
| PM2 app name | `bullmq-dashboard` |
| Mode | `fork`, 1 instance |
| Bound to | `127.0.0.1` only |
| Logs | `logs/out.log`, `logs/error.log` |

The port is **18211**, chosen to stay clear of the ports you use day to day (3000, 4000,
5000, 8000, 8080, Vite's 5173). It also sits below macOS's ephemeral range (49152+), so the
OS won't hand the same port to another process while PM2 is restarting.

## First-time setup

Already done on this machine, but this is the full sequence if you ever start over:

```bash
npm install
npm run pm2:start     # builds the frontend, starts PM2, saves the process list
```

Then open <http://localhost:18211>. The first account you register becomes the admin, after
which registration is closed.

## Everyday commands

```bash
npm run pm2:status    # is it running? how many restarts?
npm run pm2:logs      # tail both log files
npm run pm2:reload    # rebuild the frontend and restart with the current config
npm run pm2:stop      # stop, but keep it in PM2's list
npm run pm2:delete    # remove from PM2 entirely
```

Raw PM2 works too: `pm2 status`, `pm2 logs bullmq-dashboard`, `pm2 monit`.

## After you change code

The backend is loaded once at startup and the frontend is served from `dist/`, so neither
picks up edits on its own:

```bash
npm run pm2:reload
```

That runs `vite build` and then `pm2 start ecosystem.config.cjs --update-env`.

**Use `pm2 start ecosystem.config.cjs`, not `pm2 restart bullmq-dashboard`, when you've
changed the config.** `pm2 restart --update-env` re-reads your *shell* environment, not the
ecosystem file, so edits to `env` (port, host) are silently ignored. Starting from the file
re-reads it. The npm script already does the right thing.

For active development, PM2 isn't the right tool — use `npm run dev` (nodemon + Vite with
hot reload) on its usual ports and leave the PM2 instance running or stopped as you prefer.

## Surviving a reboot

`pm2 save` (run by `npm run pm2:start`) writes the current process list to
`~/.pm2/dump.pm2`, so `pm2 resurrect` brings everything back. To have that happen
automatically at login, register PM2 with launchd — this needs sudo, so run it yourself:

```bash
pm2 startup            # prints a sudo command
# paste and run the command it prints, then:
pm2 save
```

Without this step, the dashboard stays up through crashes and logouts but not through a
restart of your Mac; `pm2 resurrect` starts it again.

## Configuration

Values live in two places:

- **`.env`** — secrets and shared settings: `JWT_SECRET`, `ENCRYPTION_KEY` (exactly 32
  characters), `DB_PATH`. Not committed.
- **`ecosystem.config.cjs`** — how the service runs: `NODE_ENV=production`, `PORT=18211`,
  `HOST=127.0.0.1`, `CORS_ORIGIN`.

PM2's `env` wins over `.env`: `dotenv` never overwrites a variable that's already set. That
is why `.env` can keep `NODE_ENV=development` for `npm run dev` while the PM2 service runs
in production mode.

`NODE_ENV=production` does two things that matter here: the server serves the built SPA
from `dist/` (so the whole dashboard is on one port, no Vite needed), and
`validateSecrets()` refuses to start on default or missing secrets instead of only warning.

## Why fork mode with one instance

Cluster mode would break this app. Each process keeps state that must exist exactly once:
the SQLite handle, pooled Redis connections, **SSH tunnels**, the queue-list cache, and the
alert and metrics timers. Two workers would open two sets of SSH tunnels to your bastions
and sample metrics twice.

Related settings, and why they're set:

- `kill_timeout: 15000` — shutdown closes BullMQ queues, Redis clients and SSH tunnels.
  PM2's 1.6s default can cut that short.
- `watch: false` — restarting on every file write would drop live tunnels mid-request.
- `min_uptime` / `restart_delay` — a crash loop backs off instead of spinning.
- `max_memory_restart: '500M'` — a restart is cheap; a runaway process isn't.

## Security notes

- **Loopback only.** `HOST=127.0.0.1` means nothing on your network can reach the
  dashboard, only this machine. This matters: the database holds Redis passwords and SSH
  private keys, and there's no network protection in front of it. `127.0.0.1` is also the
  server's default when `HOST` is unset; binding every interface needs an explicit
  `HOST=0.0.0.0`, which on a shared Wi-Fi network exposes it to everyone there.
- `CORS_ORIGIN` is pinned to `http://localhost:18211` and `http://127.0.0.1:18211`, so a
  malicious page in your browser can't script requests against the API.
- Log files can contain hostnames and error details from your Redis servers. `logs/` is
  gitignored.
- `data/config.db` holds encrypted credentials. Its encryption depends entirely on
  `ENCRYPTION_KEY` in `.env` — back that up alongside the database, and losing it means
  losing every stored password and key.

## Troubleshooting

**Nothing at localhost:18211.** Check `pm2 status`. If it says `errored` or the restart
count is climbing, read the reason:

```bash
tail -50 logs/error.log
```

**A config change had no effect.** You probably used `pm2 restart`. Run
`npm run pm2:reload`.

**Port already taken.** Find the other process, or change `PORT` and the two `CORS_ORIGIN`
entries in `ecosystem.config.cjs` together, then `npm run pm2:reload`:

```bash
lsof -nP -iTCP:18211 -sTCP:LISTEN
```

**Frontend looks stale.** `dist/` is only rebuilt by a build step. Run `npm run pm2:reload`
(or `npm run build`) and hard-reload the browser.

**Refuses to start with a security error.** `NODE_ENV=production` enforces real secrets:
`JWT_SECRET` must not be the repo default, and `ENCRYPTION_KEY` must be exactly 32
characters. Never change `ENCRYPTION_KEY` on an existing database — stored Redis passwords
and SSH keys become undecryptable.

**SSH-tunnelled connection failing.** The logs name the cause:

```bash
grep SSH logs/out.log | tail -20
```

A healthy tunnel logs `[SSH] Tunnel <id> ready: 127.0.0.1:<port> -> <redis> via <user>@<host>`.
If a channel can't be opened, the message says whether the SSH host refused the forward or
never answered, and reminds you that Redis host/port are resolved *on the SSH server*
(often `localhost:6379` there) and that sshd needs `AllowTcpForwarding yes`.
