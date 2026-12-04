# AttendTrack Server Operations & Security Guide

## Required Environment Variables
Copy `server/.env.example` to `server/.env` and configure:
- `JWT_SECRET`: Cryptographically random secret (minimum 32 characters). Startup fails if set to a weak/short value; if omitted, a 512-bit secret is automatically generated and persisted in SQLite `system_settings`.
- `DB_PATH`: Optional SQLite database file path (defaults to `server/attendance.db`). Parent directories are created automatically. Set this to a persistent volume path (e.g., `/var/data/attendance.db`) when deploying to cloud containers.
- `CORS_ORIGIN`: Comma-separated list of allowed origins (omit or set to deployment origin in production).
- `INITIAL_ADMIN_EMAIL`, `INITIAL_ADMIN_NAME`, `INITIAL_ADMIN_PASSWORD`: Optional env bootstrap when the `admin` table is empty. Alternatively, use the one-time setup flow (`POST /api/auth/setup`) on first boot.
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `APP_BASE_URL`: Optional SMTP settings for password reset emails.

## Persistent Data Guarantees
- Zero demo teachers, students, classes, or attendance records are seeded.
- All records are persisted in SQLite (`WAL` mode with `synchronous = FULL`) and remain stored indefinitely across restarts until modified or deleted by an Administrator.
- Only authenticated `admin` accounts can create, edit, or delete teachers, students, and classes.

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
