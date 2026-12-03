# AttendTrack Server Operations & Security Guide

## Required Environment Variables
Copy `server/.env.example` to `server/.env` and configure:
- `JWT_SECRET`: Required cryptographically random secret (minimum 32 characters). Startup fails if missing or weak.
- `CORS_ORIGIN`: Comma-separated list of allowed origins (omit or set to deployment origin in production).
- `INITIAL_ADMIN_EMAIL`, `INITIAL_ADMIN_NAME`, `INITIAL_ADMIN_PASSWORD`: Optional env bootstrap when the `admin` table is empty. Alternatively, use the one-time setup flow (`POST /api/auth/setup`) on first boot.
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `APP_BASE_URL`: Optional SMTP settings for password reset emails.

## Database Maintenance & Backups
- **Reset database (clean production start)**:
  ```bash
  npm run db:reset
  ```
- **Online SQLite backup**:
  Uses `better-sqlite3`'s online `.backup()` API safely while WAL mode is active, writing timestamped snapshots to `server/backups/`:
  ```bash
  npm run db:backup
  ```
  Schedule `npm run db:backup` via cron or host platform scheduler and copy snapshots to off-host encrypted storage.
