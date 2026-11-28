import Database from 'better-sqlite3';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { existsSync, mkdirSync } from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const dbPath = process.env.DB_PATH || join(__dirname, '../../data/config.db');
const dbDir = dirname(dbPath);

// Create data directory if it doesn't exist
if (!existsSync(dbDir)) {
  mkdirSync(dbDir, { recursive: true });
}

const db = new Database(dbPath);

// Enable WAL mode for better performance
db.pragma('journal_mode = WAL');

// Enforce foreign key constraints (needed for ON DELETE CASCADE to work).
db.pragma('foreign_keys = ON');

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS connections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    password TEXT,
    database INTEGER DEFAULT 0,
    tls BOOLEAN DEFAULT 0,
    tls_cert TEXT,
    tls_key TEXT,
    tls_ca TEXT,
    -- Optional SSH tunnel to reach a Redis that isn't exposed publicly.
    -- ssh_password / ssh_private_key / ssh_passphrase are AES-encrypted.
    ssh_enabled INTEGER DEFAULT 0,
    ssh_host TEXT,
    ssh_port INTEGER DEFAULT 22,
    ssh_username TEXT,
    ssh_auth_method TEXT DEFAULT 'password',
    ssh_password TEXT,
    ssh_private_key TEXT,
    ssh_passphrase TEXT,
    ssh_agent_sock TEXT,
    ssh_host_fingerprint TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    action TEXT NOT NULL,
    details TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users (id)
  );

  CREATE TABLE IF NOT EXISTS alert_settings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    connection_id INTEGER NOT NULL,
    slack_webhook_url TEXT,
    memory_threshold INTEGER DEFAULT 90,
    enabled BOOLEAN DEFAULT 1,
    last_alert_sent DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (connection_id) REFERENCES connections (id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    device_type TEXT,
    device_icon TEXT,
    device_name TEXT,
    browser TEXT,
    os TEXT,
    os_name TEXT,
    ip_address TEXT,
    location TEXT,
    created_at TEXT NOT NULL,
    last_activity TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions (user_id);

  -- Periodic per-queue samples: counts, throughput and worker attachment.
  -- Gives the dashboard history that outlives a page reload and lets alerts
  -- reason about trends (e.g. "backlog grew for N samples in a row").
  CREATE TABLE IF NOT EXISTS queue_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    connection_id INTEGER NOT NULL,
    queue_name TEXT NOT NULL,
    captured_at INTEGER NOT NULL,
    waiting INTEGER DEFAULT 0,
    active INTEGER DEFAULT 0,
    delayed INTEGER DEFAULT 0,
    prioritized INTEGER DEFAULT 0,
    failed INTEGER DEFAULT 0,
    completed INTEGER DEFAULT 0,
    backlog INTEGER DEFAULT 0,
    processed_per_min REAL DEFAULT 0,
    added_per_min REAL DEFAULT 0,
    failed_per_min REAL DEFAULT 0,
    avg_duration_ms INTEGER,
    workers INTEGER,
    paused INTEGER DEFAULT 0,
    FOREIGN KEY (connection_id) REFERENCES connections (id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_queue_snapshots_lookup
    ON queue_snapshots (connection_id, queue_name, captured_at);
  CREATE INDEX IF NOT EXISTS idx_queue_snapshots_captured
    ON queue_snapshots (captured_at);

  -- One cooldown row per (connection, rule, queue) so a noisy queue can't
  -- suppress alerts for a different rule or a different queue.
  CREATE TABLE IF NOT EXISTS alert_cooldowns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    connection_id INTEGER NOT NULL,
    rule_key TEXT NOT NULL,
    last_sent_at INTEGER NOT NULL,
    UNIQUE (connection_id, rule_key),
    FOREIGN KEY (connection_id) REFERENCES connections (id) ON DELETE CASCADE
  );

  -- Per-queue diagnostic profile (see server/services/queue/profiles.js):
  -- which job fields the duplicate scan and payload diff read. JSON. A queue
  -- with no row uses a preset picked by sampling its jobs.
  -- Last discovered queue list per connection, so a restart can show the
  -- queues immediately while a fresh SCAN runs in the background.
  CREATE TABLE IF NOT EXISTS queue_list_cache (
    connection_id INTEGER PRIMARY KEY,
    key_prefix TEXT NOT NULL,
    names TEXT NOT NULL,
    scanned_at INTEGER NOT NULL,
    FOREIGN KEY (connection_id) REFERENCES connections (id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS queue_profiles (
    connection_id INTEGER NOT NULL,
    queue_name TEXT NOT NULL,
    profile TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (connection_id, queue_name),
    FOREIGN KEY (connection_id) REFERENCES connections (id) ON DELETE CASCADE
  );

  -- Saved job history (services/JobHistory.js): one row per job, kept after
  -- Redis removes the job. fields holds the picked payload values as
  -- {"path": "value"}; NULL means the job was gone before it could be read.
  CREATE TABLE IF NOT EXISTS job_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    connection_id INTEGER NOT NULL,
    queue_name TEXT NOT NULL,
    job_id TEXT NOT NULL,
    name TEXT,
    fields TEXT,
    status TEXT NOT NULL,
    seen_at INTEGER NOT NULL,
    added_at INTEGER,
    started_at INTEGER,
    finished_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    checked_at INTEGER,
    UNIQUE (connection_id, queue_name, job_id),
    FOREIGN KEY (connection_id) REFERENCES connections (id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_job_history_seen ON job_history (connection_id, queue_name, seen_at);
  CREATE INDEX IF NOT EXISTS idx_job_history_status ON job_history (connection_id, queue_name, status);

  -- Where the recorder stopped reading each queue's events stream.
  CREATE TABLE IF NOT EXISTS job_history_cursors (
    connection_id INTEGER NOT NULL,
    queue_name TEXT NOT NULL,
    last_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    gap_at INTEGER,
    last_error TEXT,
    updated_at INTEGER,
    PRIMARY KEY (connection_id, queue_name),
    FOREIGN KEY (connection_id) REFERENCES connections (id) ON DELETE CASCADE
  );
`);

// Additive migrations for tables that already exist in the wild.
const addColumnIfMissing = (table, column, definition) => {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some(c => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
};

// Queue-level alert rules. 0 / NULL means "rule disabled".
addColumnIfMissing('alert_settings', 'backlog_threshold', 'INTEGER DEFAULT 0');
addColumnIfMissing('alert_settings', 'failure_rate_threshold', 'REAL DEFAULT 0');
addColumnIfMissing('alert_settings', 'backlog_growth_samples', 'INTEGER DEFAULT 0');
addColumnIfMissing('alert_settings', 'alert_on_stalled', 'INTEGER DEFAULT 0');
addColumnIfMissing('alert_settings', 'alert_on_no_workers', 'INTEGER DEFAULT 0');

// SSH tunnel support for connections created before it existed.
addColumnIfMissing('connections', 'ssh_enabled', 'INTEGER DEFAULT 0');
addColumnIfMissing('connections', 'ssh_host', 'TEXT');
addColumnIfMissing('connections', 'ssh_port', 'INTEGER DEFAULT 22');
addColumnIfMissing('connections', 'ssh_username', 'TEXT');
addColumnIfMissing('connections', 'ssh_auth_method', "TEXT DEFAULT 'password'");
addColumnIfMissing('connections', 'ssh_password', 'TEXT');
addColumnIfMissing('connections', 'ssh_private_key', 'TEXT');
addColumnIfMissing('connections', 'ssh_passphrase', 'TEXT');
addColumnIfMissing('connections', 'ssh_agent_sock', 'TEXT');
addColumnIfMissing('connections', 'ssh_host_fingerprint', 'TEXT');

// Metrics history (Phase 4): p95 timings per sample, hourly rollups kept
// longer than raw samples, SLO rules with their current state and history,
// and app-wide settings such as the Prometheus token hash.
addColumnIfMissing('queue_snapshots', 'duration_p95_ms', 'INTEGER');
addColumnIfMissing('queue_snapshots', 'wait_p95_ms', 'INTEGER');
addColumnIfMissing('queue_snapshots', 'wait_avg_ms', 'INTEGER');

db.exec(`
  CREATE TABLE IF NOT EXISTS queue_metrics_hourly (
    connection_id INTEGER NOT NULL,
    queue_name TEXT NOT NULL,
    hour INTEGER NOT NULL,
    samples INTEGER NOT NULL,
    backlog_avg REAL,
    backlog_max INTEGER,
    processed_per_min REAL,
    added_per_min REAL,
    failed_per_min REAL,
    duration_avg_ms REAL,
    duration_p95_ms INTEGER,
    wait_avg_ms REAL,
    wait_p95_ms INTEGER,
    workers_min INTEGER,
    workers_avg REAL,
    PRIMARY KEY (connection_id, queue_name, hour),
    FOREIGN KEY (connection_id) REFERENCES connections (id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_queue_metrics_hourly_hour ON queue_metrics_hourly (hour);

  CREATE TABLE IF NOT EXISTS slo_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    connection_id INTEGER NOT NULL,
    queue_name TEXT NOT NULL,
    name TEXT NOT NULL,
    metric TEXT NOT NULL,
    threshold REAL NOT NULL,
    objective REAL NOT NULL,
    window_hours INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    notify_slack INTEGER NOT NULL DEFAULT 1,
    webhook_url TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (connection_id) REFERENCES connections (id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS slo_state (
    rule_id INTEGER NOT NULL,
    queue_name TEXT NOT NULL,
    status TEXT NOT NULL,
    since INTEGER NOT NULL,
    attained_pct REAL,
    budget_used REAL,
    burn_rate_1h REAL,
    current_value REAL,
    samples INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (rule_id, queue_name),
    FOREIGN KEY (rule_id) REFERENCES slo_rules (id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS slo_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rule_id INTEGER NOT NULL,
    queue_name TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT NOT NULL,
    at INTEGER NOT NULL,
    attained_pct REAL,
    budget_used REAL,
    notified INTEGER NOT NULL DEFAULT 0,
    notify_error TEXT,
    FOREIGN KEY (rule_id) REFERENCES slo_rules (id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_slo_events_rule ON slo_events (rule_id, at);

  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at INTEGER NOT NULL
  );
`);

// Roles and SSO (Phase 5). Existing users become admins so an upgrade changes
// nothing for them. SSO users are matched on (oidc_issuer, oidc_subject) and
// get an unusable random password hash.
addColumnIfMissing('users', 'role', "TEXT NOT NULL DEFAULT 'admin'");
addColumnIfMissing('users', 'disabled', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'auth_provider', "TEXT NOT NULL DEFAULT 'local'");
addColumnIfMissing('users', 'email', 'TEXT');
addColumnIfMissing('users', 'display_name', 'TEXT');
addColumnIfMissing('users', 'oidc_issuer', 'TEXT');
addColumnIfMissing('users', 'oidc_subject', 'TEXT');
addColumnIfMissing('users', 'last_login_at', 'INTEGER');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_oidc ON users (oidc_issuer, oidc_subject) WHERE oidc_subject IS NOT NULL');

// Read-only connections: nothing may change data in that Redis, whatever the
// user's role. Admins can still edit the connection itself.
addColumnIfMissing('connections', 'read_only', 'INTEGER NOT NULL DEFAULT 0');

// BullMQ key prefix (Queue/Worker `prefix` option). NULL means BullMQ's
// default "bull", so connections created before this existed are unchanged.
addColumnIfMissing('connections', 'key_prefix', 'TEXT');

// Keys for AI agents calling /mcp. Only the SHA-256 of a key is stored; the key
// itself is shown once, when it is created. connection_ids is a JSON array of
// connection ids the agent may read, or NULL for all of them. scope is 'read'
// today: there are no write tools.
db.exec(`
  CREATE TABLE IF NOT EXISTS agent_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    key_sha256 TEXT NOT NULL UNIQUE,
    key_hint TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'read',
    connection_ids TEXT,
    expires_at INTEGER,
    created_by INTEGER,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  );
`);

// Actions an AI agent asked for through /mcp. An agent can never act: it files
// a request here and a person (operator or admin) approves or rejects it in the
// dashboard, which then runs exactly what was stored. params and preview are
// JSON; reason is the agent's own words and is untrusted text.
db.exec(`
  CREATE TABLE IF NOT EXISTS agent_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key_id INTEGER NOT NULL,
    agent_name TEXT NOT NULL,
    connection_id INTEGER NOT NULL,
    queue_name TEXT NOT NULL,
    action TEXT NOT NULL,
    params TEXT NOT NULL,
    reason TEXT NOT NULL,
    preview TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    decided_by INTEGER,
    decided_at INTEGER,
    result TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_agent_requests_status ON agent_requests (status, created_at);
`);

// What the team learned about a failure cause: what it means and what to do.
// Matched on the connection, a queue name or pattern, and the normalised error
// text (the same key the failure list groups by), so the note shows up again
// the next time that error does.
db.exec(`
  CREATE TABLE IF NOT EXISTS known_causes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    connection_id INTEGER NOT NULL,
    queue_pattern TEXT NOT NULL,
    cause_key TEXT NOT NULL,
    title TEXT NOT NULL,
    explanation TEXT,
    action TEXT,
    link TEXT,
    created_by INTEGER,
    created_at INTEGER NOT NULL,
    updated_by INTEGER,
    updated_at INTEGER NOT NULL,
    UNIQUE (connection_id, queue_pattern, cause_key),
    FOREIGN KEY (connection_id) REFERENCES connections (id) ON DELETE CASCADE
  );
`);

export default db;
