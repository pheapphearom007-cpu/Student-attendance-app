const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'attendance.db');
if (DB_PATH !== ':memory:') {
  fs.mkdirSync(path.dirname(path.resolve(DB_PATH)), { recursive: true });
}
const db = new Database(DB_PATH);

const WEAK_PASSWORDS = new Set([
  '123456',
  '12345678',
  '123456789',
  'password',
  'password1',
  'password123',
  'admin123',
  'teacher123',
  'student123',
  'teach123',
  'stu123',
  'qwerty123',
  'letmein1'
]);

function isHashedPassword(value) {
  return typeof value === 'string' && /^\$2[aby]\$/.test(value);
}

const BCRYPT_ROUNDS = Number(process.env.BCRYPT_ROUNDS) || 10;

function hashPassword(password) {
  return bcrypt.hashSync(password, BCRYPT_ROUNDS);
}

function validatePasswordStrength(password) {
  if (typeof password !== 'string') {
    return { valid: false, message: 'Password must be a string.' };
  }
  if (password.length < 8 || password.length > 128) {
    return { valid: false, message: 'Password must be between 8 and 128 characters.' };
  }
  if (WEAK_PASSWORDS.has(password.trim().toLowerCase())) {
    return { valid: false, message: 'Password is too common or weak. Choose a stronger password.' };
  }
  if (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password)) {
    return {
      valid: false,
      message: 'Password must include at least one uppercase letter, one lowercase letter, and one number.'
    };
  }
  return { valid: true };
}

function migratePlainPasswords() {
  ['admin', 'teachers', 'students'].forEach((table) => {
    const rows = db.prepare(`SELECT id, password FROM ${table}`).all();
    rows.forEach((row) => {
      if (row.password && !isHashedPassword(row.password)) {
        const hashed = hashPassword(row.password);
        db.prepare(`UPDATE ${table} SET password = ? WHERE id = ?`).run(hashed, row.id);
      }
    });
  });
}

// Enable foreign key constraints and SQLite reliability pragmas
db.pragma('foreign_keys = ON');
if (DB_PATH !== ':memory:') {
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
}
db.pragma('busy_timeout = 5000');

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS admin (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    token_version INTEGER NOT NULL DEFAULT 1,
    must_change_password INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS teachers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    password TEXT NOT NULL,
    subject TEXT DEFAULT '',
    token_version INTEGER NOT NULL DEFAULT 1,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    is_deleted INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS classes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    teacher_id INTEGER,
    is_deleted INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (teacher_id) REFERENCES teachers(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS students (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    password TEXT NOT NULL,
    class_id INTEGER,
    phone TEXT DEFAULT '',
    token_version INTEGER NOT NULL DEFAULT 1,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    is_deleted INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS attendance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL,
    class_id INTEGER NOT NULL,
    date TEXT NOT NULL,
    status TEXT NOT NULL,
    remark TEXT DEFAULT '',
    is_deleted INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE,
    FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS academic_years (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    start_date TEXT NOT NULL,
    end_date TEXT NOT NULL,
    is_active INTEGER DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS semesters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    academic_year_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    start_date TEXT NOT NULL,
    end_date TEXT NOT NULL,
    FOREIGN KEY (academic_year_id) REFERENCES academic_years(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    user_id INTEGER,
    user_role TEXT,
    action TEXT NOT NULL,
    target_table TEXT,
    record_id INTEGER,
    details TEXT,
    ip_address TEXT,
    user_agent TEXT
  );

  CREATE TABLE IF NOT EXISTS password_reset_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    user_role TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS system_settings (
    key TEXT PRIMARY KEY,
    val TEXT
  );
`);

function ensureColumnExists(table, column, typeDef) {
  try {
    const pragma = db.prepare(`PRAGMA table_info(${table})`).all();
    const exists = pragma.some((col) => col.name === column);
    if (!exists) {
      db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${typeDef}`).run();
    }
  } catch (err) {
    console.warn(`Column migration check warning for ${table}.${column}:`, err.message);
  }
}

['teachers', 'classes', 'students', 'attendance'].forEach((t) =>
  ensureColumnExists(t, 'is_deleted', 'INTEGER NOT NULL DEFAULT 0')
);
['admin', 'teachers', 'students'].forEach((t) => {
  ensureColumnExists(t, 'token_version', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumnExists(t, 'must_change_password', 'INTEGER NOT NULL DEFAULT 0');
});
ensureColumnExists('audit_logs', 'ip_address', 'TEXT');
ensureColumnExists('audit_logs', 'user_agent', 'TEXT');

// Deduplicate any legacy overlapping active attendance rows before enforcing partial unique index
try {
  db.exec(`
    DELETE FROM attendance
    WHERE is_deleted = 0
      AND id NOT IN (
        SELECT MAX(id)
        FROM attendance
        WHERE is_deleted = 0
        GROUP BY student_id, date
      );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_teachers_active_email
      ON teachers(LOWER(email)) WHERE is_deleted = 0;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_students_active_email
      ON students(LOWER(email)) WHERE is_deleted = 0;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_attendance_active_student_date
      ON attendance(student_id, date) WHERE is_deleted = 0;

    CREATE INDEX IF NOT EXISTS idx_attendance_class_date
      ON attendance(class_id, date) WHERE is_deleted = 0;

    CREATE INDEX IF NOT EXISTS idx_students_class_id
      ON students(class_id) WHERE is_deleted = 0;

    CREATE INDEX IF NOT EXISTS idx_classes_teacher_id
      ON classes(teacher_id) WHERE is_deleted = 0;

    CREATE INDEX IF NOT EXISTS idx_reset_tokens_hash
      ON password_reset_tokens(token_hash);
  `);
} catch (err) {
  console.warn('Index creation warning:', err.message);
}

migratePlainPasswords();

function logAudit(userId, userRole, action, targetTable, recordId, details, meta = {}) {
  try {
    db.prepare(`
      INSERT INTO audit_logs (timestamp, user_id, user_role, action, target_table, record_id, details, ip_address, user_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      new Date().toISOString(),
      userId || null,
      userRole || 'anonymous',
      action,
      targetTable || null,
      recordId || null,
      typeof details === 'object' ? JSON.stringify(details) : (details || ''),
      meta.ip || null,
      meta.userAgent || null
    );
  } catch (err) {
    console.error('Failed to write audit log:', err.message);
  }
}

function bootstrapInitialAdminFromEnv() {
  const adminCount = db.prepare('SELECT COUNT(*) as count FROM admin').get().count;
  if (adminCount > 0) return { bootstrapped: false, reason: 'admin_exists' };

  const email = (process.env.INITIAL_ADMIN_EMAIL || '').trim().toLowerCase();
  const name = (process.env.INITIAL_ADMIN_NAME || 'System Administrator').trim();
  const password = process.env.INITIAL_ADMIN_PASSWORD || '';

  if (!email || !password) {
    return { bootstrapped: false, reason: 'env_not_configured' };
  }

  const pwdCheck = validatePasswordStrength(password);
  if (!pwdCheck.valid) {
    throw new Error(`Invalid INITIAL_ADMIN_PASSWORD: ${pwdCheck.message}`);
  }

  const info = db
    .prepare('INSERT INTO admin (name, email, password, token_version, must_change_password) VALUES (?, ?, ?, 1, 0)')
    .run(name, email, hashPassword(password));

  logAudit(info.lastInsertRowid, 'admin', 'INITIAL_ADMIN_BOOTSTRAP', 'admin', info.lastInsertRowid, { email });
  return { bootstrapped: true, id: info.lastInsertRowid, email };
}

bootstrapInitialAdminFromEnv();

module.exports = db;
module.exports.DB_PATH = DB_PATH;
module.exports.hashPassword = hashPassword;
module.exports.isHashedPassword = isHashedPassword;
module.exports.validatePasswordStrength = validatePasswordStrength;
module.exports.logAudit = logAudit;
module.exports.bootstrapInitialAdminFromEnv = bootstrapInitialAdminFromEnv;
