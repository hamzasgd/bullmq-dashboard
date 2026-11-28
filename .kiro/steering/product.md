# Product

BullMQ Dashboard is a secure, web-based dashboard for monitoring and managing BullMQ queues across multiple Redis databases, including remote servers.

## Core Capabilities

- **Authentication**: JWT-based login with bcrypt-hashed passwords. The first registered user becomes the admin, after which registration is disabled.
- **Multiple connections**: Manage several Redis databases from one dashboard. Redis passwords are encrypted at rest with AES-256.
- **Remote & secure**: Supports remote Redis servers with optional TLS/SSL (cert, key, CA).
- **Queue management**: Pause/resume queues, clean completed/failed jobs, empty queues.
- **Job operations**: Inspect job details (data, progress, logs, errors), retry failed jobs, promote delayed jobs, and remove individual jobs.
- **Monitoring & alerts**: Real-time queue statistics, Redis stats, and configurable Slack webhook alerts (e.g. memory threshold).
- **Sessions**: View and revoke active user sessions.

## Key Concepts

- A **connection** is a configured Redis server. All queue and job operations are scoped to a connection via `connectionId`.
- A **queue** is a BullMQ queue within a connection. Jobs exist in states: waiting, active, completed, failed, delayed.

## Security Notes

- User passwords are hashed with bcrypt; Redis passwords are AES-256 encrypted before storage.
- All API endpoints except login/register require a valid JWT.
- `JWT_SECRET` and `ENCRYPTION_KEY` (exactly 32 chars) must be set; change defaults in production.
