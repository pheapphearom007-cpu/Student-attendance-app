require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const nodemailer = require('nodemailer');
const db = require('./db');

const KNOWN_WEAK_SECRETS = new Set([
  'attendtrack_super_secret_jwt_key_production_2026',
  'replace_with_a_cryptographically_random_32_plus_char_secret',
  'secret',
  'changeme'
]);

function resolveJwtSecret() {
  const envSecret = process.env.JWT_SECRET;
  if (envSecret !== undefined && envSecret !== '') {
    if (envSecret.length < 32 || KNOWN_WEAK_SECRETS.has(envSecret)) {
      throw new Error(
        'FATAL: JWT_SECRET environment variable must be a strong random string of at least 32 characters.'
      );
    }
    return envSecret;
  }

  const row = db.prepare("SELECT val FROM system_settings WHERE key = 'jwt_secret'").get();
  if (row && typeof row.val === 'string' && row.val.length >= 32 && !KNOWN_WEAK_SECRETS.has(row.val)) {
    return row.val;
  }

  const generated = crypto.randomBytes(64).toString('hex');
  db.prepare("INSERT OR REPLACE INTO system_settings (key, val) VALUES ('jwt_secret', ?)").run(generated);
  if (process.env.NODE_ENV !== 'test') {
    console.warn('JWT_SECRET env var not set; generated and persisted a 512-bit secret in SQLite system_settings.');
  }
  return generated;
}

const JWT_SECRET = resolveJwtSecret();

const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '8h';
const PORT = Number(process.env.PORT) || 5000;
const IS_PROD = process.env.NODE_ENV === 'production';

const ROLE_TABLES = {
  admin: { table: 'admin', hasSoftDelete: false },
  teacher: { table: 'teachers', hasSoftDelete: true },
  student: { table: 'students', hasSoftDelete: true }
};

const VALID_ATTENDANCE_STATUSES = new Set(['present', 'absent', 'late', 'excused']);

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// -------------------------------------------------------------
// SECURITY HEADERS & CORS
// -------------------------------------------------------------
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        scriptSrcAttr: ["'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net'],
        fontSrc: ["'self'", 'https://cdn.jsdelivr.net'],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: IS_PROD ? [] : null
      }
    },
    hsts: IS_PROD ? undefined : false,
    frameguard: { action: 'deny' },
    noSniff: true,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
  })
);

const allowedOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors((req, callback) => {
    const origin = req.get('origin');
    const host = req.get('host');
    const sameOrigin = host ? `${req.protocol}://${host}` : null;

    if (!origin || (sameOrigin && origin === sameOrigin) || allowedOrigins.includes(origin)) {
      return callback(null, { origin: true, credentials: true });
    }
    return callback(new Error('CORS origin not allowed'));
  })
);

app.use(cookieParser());
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));

// Rate Limiting
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.AUTH_RATE_LIMIT_MAX) || 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many authentication attempts. Please try again later.' }
});

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.API_RATE_LIMIT_MAX) || 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many API requests from this IP. Please try again later.' }
});

app.use('/api/', apiLimiter);

// -------------------------------------------------------------
// VALIDATION, CSV & AUTH HELPERS
// -------------------------------------------------------------
function getRequestMeta(req) {
  return {
    ip: req.ip || req.connection?.remoteAddress || null,
    userAgent: (req.get('user-agent') || '').slice(0, 255)
  };
}

function isValidEmail(email) {
  if (typeof email !== 'string') return false;
  const trimmed = email.trim();
  if (trimmed.length === 0 || trimmed.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}

function parsePositiveInt(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const num = Number(value.trim());
    return Number.isSafeInteger(num) && num > 0 ? num : null;
  }
  return null;
}

function isValidDate(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function sanitizeCsvCell(value) {
  let str = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(str) || /^[=+\-@\t\r]/.test(str.trimStart())) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function parsePagination(req, defaultLimit = 100, maxLimit = 500) {
  const rawLimit = req.query.limit;
  const rawOffset = req.query.offset;
  let limit = defaultLimit;
  let offset = 0;

  if (rawLimit !== undefined) {
    const parsed = parsePositiveInt(rawLimit);
    if (!parsed) return { error: 'Invalid limit parameter.' };
    limit = Math.min(parsed, maxLimit);
  }
  if (rawOffset !== undefined) {
    if (typeof rawOffset !== 'string' || !/^\d+$/.test(rawOffset.trim())) {
      return { error: 'Invalid offset parameter.' };
    }
    offset = Number(rawOffset.trim());
  }
  return { limit, offset };
}

function comparePassword(inputPassword, storedPassword) {
  if (typeof storedPassword !== 'string' || typeof inputPassword !== 'string' || !inputPassword) {
    return false;
  }
  if (/^\$2[aby]\$/.test(storedPassword)) {
    return bcrypt.compareSync(inputPassword, storedPassword);
  }
  return false;
}

function hashResetToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function issueAuthToken(user, role) {
  return jwt.sign(
    {
      id: user.id,
      email: user.email,
      name: user.name,
      role,
      tv: user.token_version || 1
    },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN, jwtid: crypto.randomUUID() }
  );
}

function setSessionCookie(res, token) {
  res.cookie('atk_token', token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: IS_PROD,
    path: '/',
    maxAge: 8 * 60 * 60 * 1000
  });
}

function clearSessionCookie(res) {
  res.clearCookie('atk_token', {
    httpOnly: true,
    sameSite: 'strict',
    secure: IS_PROD,
    path: '/'
  });
}

function getScopedUserRow(role, id) {
  const cfg = ROLE_TABLES[role];
  if (!cfg) return null;
  const softClause = cfg.hasSoftDelete ? ' AND is_deleted = 0' : '';
  return db
    .prepare(`SELECT id, name, email, token_version, must_change_password FROM ${cfg.table} WHERE id = ?${softClause}`)
    .get(id);
}

async function sendPasswordResetEmail(toEmail, resetToken) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
    return false;
  }
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT) || 587,
    secure: process.env.SMTP_SECURE === 'true',
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });
  const baseUrl = (process.env.APP_BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
  const resetUrl = `${baseUrl}/attendance_system.html?resetToken=${encodeURIComponent(resetToken)}`;

  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: toEmail,
    subject: 'AttendTrack Password Reset',
    text: `Use this link to reset your password (valid for 15 minutes): ${resetUrl}\n\nReset token: ${resetToken}`
  });
  return true;
}

function handleDbError(res, err, duplicateMsg = 'Email already exists.') {
  if (err && (err.code === 'SQLITE_CONSTRAINT_UNIQUE' || String(err.message).includes('UNIQUE constraint failed'))) {
    return res.status(409).json({ success: false, error: duplicateMsg });
  }
  return res.status(500).json({ success: false, error: 'Internal server error.' });
}

// -------------------------------------------------------------
// AUTHENTICATION & AUTHORIZATION MIDDLEWARE
// -------------------------------------------------------------
const PASSWORD_CHANGE_EXEMPT_PATHS = new Set(['/api/auth/me', '/api/auth/change-password', '/api/logout']);

function authenticateToken(req, res, next) {
  let token = req.cookies && req.cookies.atk_token ? req.cookies.atk_token : null;
  if (!token) {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    }
  }

  if (!token) {
    return res.status(401).json({ success: false, message: 'Access denied. No authorization token provided.' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = getScopedUserRow(decoded.role, decoded.id);
    if (!user || user.token_version !== decoded.tv) {
      clearSessionCookie(res);
      return res.status(401).json({ success: false, message: 'Session invalid or revoked.' });
    }

    req.user = {
      id: user.id,
      email: user.email,
      name: user.name,
      role: decoded.role,
      token_version: user.token_version,
      must_change_password: Boolean(user.must_change_password)
    };

    if (req.user.must_change_password && !PASSWORD_CHANGE_EXEMPT_PATHS.has(req.path)) {
      return res.status(403).json({
        success: false,
        code: 'PASSWORD_CHANGE_REQUIRED',
        message: 'You must change your initial password before accessing this resource.'
      });
    }

    return next();
  } catch (err) {
    return res.status(401).json({ success: false, message: 'Invalid or expired token.' });
  }
}

function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      db.logAudit(
        req.user ? req.user.id : null,
        req.user ? req.user.role : 'anonymous',
        'ROLE_DENIED',
        null,
        null,
        { path: req.originalUrl, method: req.method, requiredRoles: allowedRoles },
        getRequestMeta(req)
      );
      return res.status(403).json({ success: false, message: 'Access forbidden. Insufficient permissions.' });
    }
    return next();
  };
}

// Serve static frontend files ONLY from ./public (index.html is served on '/')
app.use(express.static(path.join(__dirname, 'public'), { dotfiles: 'ignore' }));

// -------------------------------------------------------------
// PUBLIC AUTH, BOOTSTRAP & PASSWORD RESET API
// -------------------------------------------------------------
app.get('/api/auth/setup-status', (req, res) => {
  try {
    const count = db.prepare('SELECT COUNT(*) as count FROM admin').get().count;
    return res.json({ success: true, needsSetup: count === 0 });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Internal server error.' });
  }
});

app.post('/api/auth/setup', authLimiter, (req, res) => {
  const { name, email, password } = req.body || {};
  const cleanName = typeof name === 'string' ? name.trim() : '';
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';

  if (!cleanName || cleanName.length > 120 || !isValidEmail(cleanEmail)) {
    return res.status(400).json({ success: false, message: 'Valid name and email are required.' });
  }

  const pwdCheck = db.validatePasswordStrength(password);
  if (!pwdCheck.valid) {
    return res.status(400).json({ success: false, message: pwdCheck.message });
  }

  try {
    const createInitialAdmin = db.transaction(() => {
      const adminCount = db.prepare('SELECT COUNT(*) as count FROM admin').get().count;
      if (adminCount > 0) {
        return null;
      }
      const info = db
        .prepare('INSERT INTO admin (name, email, password, token_version, must_change_password) VALUES (?, ?, ?, 1, 0)')
        .run(cleanName, cleanEmail, db.hashPassword(password));
      return {
        id: info.lastInsertRowid,
        name: cleanName,
        email: cleanEmail,
        role: 'admin',
        token_version: 1,
        must_change_password: false
      };
    });

    const admin = createInitialAdmin();
    if (!admin) {
      return res.status(403).json({ success: false, message: 'Initial setup has already been completed.' });
    }

    const token = issueAuthToken(admin, 'admin');
    setSessionCookie(res, token);
    db.logAudit(admin.id, 'admin', 'INITIAL_ADMIN_SETUP', 'admin', admin.id, { email: cleanEmail }, getRequestMeta(req));

    return res.status(201).json({ success: true, token, user: admin });
  } catch (err) {
    return handleDbError(res, err, 'Admin email already exists.');
  }
});

app.post('/api/login', authLimiter, (req, res) => {
  const { email, password, role } = req.body || {};
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const foundRole = role || 'admin';

  if (!ROLE_TABLES[foundRole]) {
    return res.status(400).json({ success: false, message: 'Invalid role specified.' });
  }
  if (!isValidEmail(cleanEmail) || typeof password !== 'string' || !password) {
    return res.status(400).json({ success: false, message: 'Valid email and password are required.' });
  }

  try {
    const cfg = ROLE_TABLES[foundRole];
    const softClause = cfg.hasSoftDelete ? ' AND is_deleted = 0' : '';
    const user = db.prepare(`SELECT * FROM ${cfg.table} WHERE LOWER(email) = ?${softClause}`).get(cleanEmail);

    if (user && comparePassword(password, user.password)) {
      const sanitizedUser = {
        id: user.id,
        name: user.name,
        email: user.email,
        role: foundRole,
        must_change_password: Boolean(user.must_change_password)
      };
      if (user.subject) sanitizedUser.subject = user.subject;
      if (user.class_id) sanitizedUser.class_id = user.class_id;

      const token = issueAuthToken(user, foundRole);
      setSessionCookie(res, token);
      db.logAudit(user.id, foundRole, 'LOGIN_SUCCESS', cfg.table, user.id, { email: cleanEmail }, getRequestMeta(req));

      return res.json({ success: true, token, user: sanitizedUser });
    }

    db.logAudit(null, foundRole, 'LOGIN_FAILED', null, null, { email: cleanEmail }, getRequestMeta(req));
    return res.status(401).json({ success: false, message: 'Invalid email, password, or role.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Internal server error.' });
  }
});

app.post('/api/logout', authenticateToken, (req, res) => {
  try {
    const cfg = ROLE_TABLES[req.user.role];
    db.prepare(`UPDATE ${cfg.table} SET token_version = token_version + 1 WHERE id = ?`).run(req.user.id);
    clearSessionCookie(res);
    db.logAudit(req.user.id, req.user.role, 'LOGOUT', cfg.table, req.user.id, {}, getRequestMeta(req));
    return res.json({ success: true, message: 'Logged out successfully.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Internal server error.' });
  }
});

app.post('/api/auth/change-password', authenticateToken, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || !currentPassword) {
    return res.status(400).json({ success: false, message: 'Current password is required.' });
  }

  const pwdCheck = db.validatePasswordStrength(newPassword);
  if (!pwdCheck.valid) {
    return res.status(400).json({ success: false, message: pwdCheck.message });
  }
  if (currentPassword === newPassword) {
    return res.status(400).json({ success: false, message: 'New password must differ from current password.' });
  }

  try {
    const cfg = ROLE_TABLES[req.user.role];
    const softClause = cfg.hasSoftDelete ? ' AND is_deleted = 0' : '';
    const user = db.prepare(`SELECT * FROM ${cfg.table} WHERE id = ?${softClause}`).get(req.user.id);

    if (!user || !comparePassword(currentPassword, user.password)) {
      return res.status(401).json({ success: false, message: 'Current password is incorrect.' });
    }

    const hashed = db.hashPassword(newPassword);
    db.prepare(
      `UPDATE ${cfg.table} SET password = ?, must_change_password = 0, token_version = token_version + 1 WHERE id = ?`
    ).run(hashed, req.user.id);

    const updatedUser = getScopedUserRow(req.user.role, req.user.id);
    const newToken = issueAuthToken(updatedUser, req.user.role);
    setSessionCookie(res, newToken);

    db.logAudit(req.user.id, req.user.role, 'PASSWORD_CHANGE', cfg.table, req.user.id, {}, getRequestMeta(req));
    return res.json({ success: true, token: newToken, message: 'Password updated successfully.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Internal server error.' });
  }
});

app.post('/api/auth/forgot-password', authLimiter, async (req, res) => {
  const { email, role } = req.body || {};
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const targetRole = role || 'student';

  if (!ROLE_TABLES[targetRole] || !isValidEmail(cleanEmail)) {
    return res.status(400).json({ success: false, message: 'Valid email and role are required.' });
  }

  try {
    const cfg = ROLE_TABLES[targetRole];
    const softClause = cfg.hasSoftDelete ? ' AND is_deleted = 0' : '';
    const user = db.prepare(`SELECT id, email FROM ${cfg.table} WHERE LOWER(email) = ?${softClause}`).get(cleanEmail);

    if (user) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashResetToken(rawToken);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();

      db.transaction(() => {
        db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ? AND user_role = ? AND used_at IS NULL').run(
          user.id,
          targetRole
        );
        db.prepare(
          'INSERT INTO password_reset_tokens (user_id, user_role, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
        ).run(user.id, targetRole, tokenHash, expiresAt, now.toISOString());
      })();

      await sendPasswordResetEmail(user.email, rawToken).catch((mailErr) => {
        console.warn('Password reset email dispatch skipped/failed:', mailErr.message);
      });

      db.logAudit(
        user.id,
        targetRole,
        'PASSWORD_RESET_REQUESTED',
        'password_reset_tokens',
        user.id,
        { email: cleanEmail },
        getRequestMeta(req)
      );
    }

    return res.json({
      success: true,
      message: 'If an account with that email exists, password reset instructions have been sent.'
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Internal server error.' });
  }
});

app.post('/api/auth/reset-password', authLimiter, (req, res) => {
  const { token, newPassword } = req.body || {};
  if (typeof token !== 'string' || !token.trim()) {
    return res.status(400).json({ success: false, message: 'Reset token is required.' });
  }

  const pwdCheck = db.validatePasswordStrength(newPassword);
  if (!pwdCheck.valid) {
    return res.status(400).json({ success: false, message: pwdCheck.message });
  }

  try {
    const tokenHash = hashResetToken(token.trim());
    const nowIso = new Date().toISOString();
    const record = db
      .prepare('SELECT * FROM password_reset_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?')
      .get(tokenHash, nowIso);

    if (!record || !ROLE_TABLES[record.user_role]) {
      return res.status(400).json({ success: false, message: 'Invalid or expired reset token.' });
    }

    const cfg = ROLE_TABLES[record.user_role];
    const softClause = cfg.hasSoftDelete ? ' AND is_deleted = 0' : '';
    const user = db.prepare(`SELECT id FROM ${cfg.table} WHERE id = ?${softClause}`).get(record.user_id);
    if (!user) {
      return res.status(400).json({ success: false, message: 'Account no longer active.' });
    }

    const hashed = db.hashPassword(newPassword);
    db.transaction(() => {
      db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE id = ?').run(nowIso, record.id);
      db.prepare(
        `UPDATE ${cfg.table} SET password = ?, must_change_password = 0, token_version = token_version + 1 WHERE id = ?`
      ).run(hashed, record.user_id);
    })();

    db.logAudit(
      record.user_id,
      record.user_role,
      'PASSWORD_RESET_COMPLETED',
      cfg.table,
      record.user_id,
      {},
      getRequestMeta(req)
    );

    return res.json({ success: true, message: 'Password has been reset successfully. Please sign in.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Internal server error.' });
  }
});

app.post(
  '/api/admin/users/:role/:id/reset-password',
  authenticateToken,
  requireRole('admin'),
  (req, res) => {
    const targetRole = req.params.role;
    const targetId = parsePositiveInt(req.params.id);
    if (!['teacher', 'student'].includes(targetRole) || !targetId) {
      return res.status(400).json({ success: false, message: 'Invalid role or user ID.' });
    }

    try {
      const cfg = ROLE_TABLES[targetRole];
      const user = db.prepare(`SELECT id, email FROM ${cfg.table} WHERE id = ? AND is_deleted = 0`).get(targetId);
      if (!user) {
        return res.status(404).json({ success: false, message: 'User not found.' });
      }

      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashResetToken(rawToken);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();

      db.transaction(() => {
        db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ? AND user_role = ? AND used_at IS NULL').run(
          targetId,
          targetRole
        );
        db.prepare(
          'INSERT INTO password_reset_tokens (user_id, user_role, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
        ).run(targetId, targetRole, tokenHash, expiresAt, now.toISOString());
        db.prepare(`UPDATE ${cfg.table} SET must_change_password = 1, token_version = token_version + 1 WHERE id = ?`).run(
          targetId
        );
      })();

      db.logAudit(
        req.user.id,
        req.user.role,
        'ADMIN_PASSWORD_RESET',
        cfg.table,
        targetId,
        { targetRole, email: user.email },
        getRequestMeta(req)
      );

      return res.json({ success: true, resetToken: rawToken, expiresAt });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Internal server error.' });
    }
  }
);

app.get('/api/auth/me', authenticateToken, (req, res) => {
  try {
    let user = null;
    if (req.user.role === 'admin') {
      user = db.prepare('SELECT id, name, email, must_change_password FROM admin WHERE id = ?').get(req.user.id);
    } else if (req.user.role === 'teacher') {
      user = db
        .prepare('SELECT id, name, email, subject, must_change_password FROM teachers WHERE id = ? AND is_deleted = 0')
        .get(req.user.id);
    } else if (req.user.role === 'student') {
      user = db
        .prepare(
          'SELECT id, name, email, class_id, phone, must_change_password FROM students WHERE id = ? AND is_deleted = 0'
        )
        .get(req.user.id);
    }

    if (!user) {
      return res.status(404).json({ success: false, message: 'User account no longer exists.' });
    }

    return res.json({
      success: true,
      user: { ...user, role: req.user.role, must_change_password: Boolean(user.must_change_password) }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Internal server error.' });
  }
});

app.get('/api/health', (req, res) => {
  try {
    const check = db.prepare('SELECT 1 AS ok').get();
    if (!check || check.ok !== 1) {
      return res.status(503).json({ success: false, status: 'degraded', database: 'sqlite' });
    }
    return res.json({ success: true, status: 'ok', database: 'sqlite', timestamp: new Date().toISOString() });
  } catch (err) {
    return res.status(503).json({ success: false, status: 'error', database: 'sqlite' });
  }
});

// -------------------------------------------------------------
// SCOPED SYNC ENDPOINT (CONDITIONAL ETAG + PAGINATED ATTENDANCE)
// -------------------------------------------------------------
app.get('/api/db/all', authenticateToken, (req, res) => {
  try {
    const pg = parsePagination(req, 5000, 10000);
    if (pg.error) return res.status(400).json({ success: false, error: pg.error });

    let classes = [];
    let teachers = [];
    let students = [];
    let attendance = [];

    if (req.user.role === 'admin') {
      classes = db.prepare('SELECT id, name, teacher_id FROM classes WHERE is_deleted = 0').all();
      teachers = db.prepare('SELECT id, name, email, subject FROM teachers WHERE is_deleted = 0').all();
      students = db.prepare('SELECT id, name, email, class_id, phone FROM students WHERE is_deleted = 0').all();
      attendance = db
        .prepare(
          'SELECT id, student_id, class_id, date, status, remark FROM attendance WHERE is_deleted = 0 ORDER BY id DESC LIMIT ? OFFSET ?'
        )
        .all(pg.limit, pg.offset)
        .reverse();
    } else if (req.user.role === 'teacher') {
      classes = db.prepare('SELECT id, name, teacher_id FROM classes WHERE teacher_id = ? AND is_deleted = 0').all(req.user.id);
      const classIds = classes.map((c) => c.id);
      teachers = db
        .prepare('SELECT id, name, email, subject FROM teachers WHERE id = ? AND is_deleted = 0')
        .all(req.user.id);
      if (classIds.length > 0) {
        const placeholders = classIds.map(() => '?').join(',');
        students = db
          .prepare(
            `SELECT id, name, email, class_id, phone FROM students WHERE class_id IN (${placeholders}) AND is_deleted = 0`
          )
          .all(...classIds);
        attendance = db
          .prepare(
            `SELECT id, student_id, class_id, date, status, remark FROM attendance WHERE class_id IN (${placeholders}) AND is_deleted = 0 ORDER BY id DESC LIMIT ? OFFSET ?`
          )
          .all(...classIds, pg.limit, pg.offset)
          .reverse();
      }
    } else {
      students = db
        .prepare('SELECT id, name, email, class_id, phone FROM students WHERE id = ? AND is_deleted = 0')
        .all(req.user.id);
      const student = students[0];
      classes =
        student && student.class_id
          ? db.prepare('SELECT id, name, teacher_id FROM classes WHERE id = ? AND is_deleted = 0').all(student.class_id)
          : [];
      if (classes[0] && classes[0].teacher_id) {
        teachers = db
          .prepare('SELECT id, name, subject FROM teachers WHERE id = ? AND is_deleted = 0')
          .all(classes[0].teacher_id);
      }
      attendance = db
        .prepare(
          'SELECT id, student_id, class_id, date, status, remark FROM attendance WHERE student_id = ? AND is_deleted = 0 ORDER BY id DESC LIMIT ? OFFSET ?'
        )
        .all(req.user.id, pg.limit, pg.offset)
        .reverse();
    }

    const payload = { classes, teachers, students, attendance };
    const etag = `"${crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex')}"`;
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }
    return res.json(payload);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

// -------------------------------------------------------------
// CLASSES ENDPOINTS
// -------------------------------------------------------------
app.get('/api/classes', authenticateToken, (req, res) => {
  const pg = parsePagination(req, 100, 500);
  if (pg.error) return res.status(400).json({ error: pg.error });

  try {
    let rows;
    let total;
    if (req.user.role === 'admin') {
      total = db.prepare('SELECT COUNT(*) as c FROM classes WHERE is_deleted = 0').get().c;
      rows = db
        .prepare('SELECT id, name, teacher_id FROM classes WHERE is_deleted = 0 ORDER BY id ASC LIMIT ? OFFSET ?')
        .all(pg.limit, pg.offset);
    } else if (req.user.role === 'teacher') {
      total = db.prepare('SELECT COUNT(*) as c FROM classes WHERE teacher_id = ? AND is_deleted = 0').get(req.user.id).c;
      rows = db
        .prepare(
          'SELECT id, name, teacher_id FROM classes WHERE teacher_id = ? AND is_deleted = 0 ORDER BY id ASC LIMIT ? OFFSET ?'
        )
        .all(req.user.id, pg.limit, pg.offset);
    } else {
      const student = db.prepare('SELECT class_id FROM students WHERE id = ? AND is_deleted = 0').get(req.user.id);
      if (student && student.class_id) {
        total = db.prepare('SELECT COUNT(*) as c FROM classes WHERE id = ? AND is_deleted = 0').get(student.class_id).c;
        rows = db.prepare('SELECT id, name, teacher_id FROM classes WHERE id = ? AND is_deleted = 0').all(student.class_id);
      } else {
        total = 0;
        rows = [];
      }
    }

    res.setHeader('X-Total-Count', String(total));
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

app.post('/api/classes', authenticateToken, requireRole('admin'), (req, res) => {
  const { name, teacher_id } = req.body || {};
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (!cleanName || cleanName.length > 120) {
    return res.status(400).json({ error: 'Valid class name (1-120 chars) is required.' });
  }

  let parsedTeacherId = null;
  if (teacher_id !== undefined && teacher_id !== null && teacher_id !== '') {
    parsedTeacherId = parsePositiveInt(teacher_id);
    if (!parsedTeacherId) return res.status(400).json({ error: 'Invalid teacher_id.' });
    const teacher = db.prepare('SELECT id FROM teachers WHERE id = ? AND is_deleted = 0').get(parsedTeacherId);
    if (!teacher) return res.status(404).json({ error: 'Assigned teacher not found.' });
  }

  try {
    const info = db
      .prepare('INSERT INTO classes (name, teacher_id, is_deleted) VALUES (?, ?, 0)')
      .run(cleanName, parsedTeacherId);
    db.logAudit(
      req.user.id,
      req.user.role,
      'CREATE_CLASS',
      'classes',
      info.lastInsertRowid,
      { name: cleanName, teacher_id: parsedTeacherId },
      getRequestMeta(req)
    );
    return res.json({ id: info.lastInsertRowid, name: cleanName, teacher_id: parsedTeacherId });
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

app.put('/api/classes/:id', authenticateToken, requireRole('admin'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid class ID.' });

  const { name, teacher_id } = req.body || {};
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (!cleanName || cleanName.length > 120) {
    return res.status(400).json({ error: 'Valid class name (1-120 chars) is required.' });
  }

  let parsedTeacherId = null;
  if (teacher_id !== undefined && teacher_id !== null && teacher_id !== '') {
    parsedTeacherId = parsePositiveInt(teacher_id);
    if (!parsedTeacherId) return res.status(400).json({ error: 'Invalid teacher_id.' });
    const teacher = db.prepare('SELECT id FROM teachers WHERE id = ? AND is_deleted = 0').get(parsedTeacherId);
    if (!teacher) return res.status(404).json({ error: 'Assigned teacher not found.' });
  }

  try {
    const existing = db.prepare('SELECT id FROM classes WHERE id = ? AND is_deleted = 0').get(id);
    if (!existing) return res.status(404).json({ error: 'Class not found.' });

    db.prepare('UPDATE classes SET name = ?, teacher_id = ? WHERE id = ? AND is_deleted = 0').run(
      cleanName,
      parsedTeacherId,
      id
    );
    db.logAudit(
      req.user.id,
      req.user.role,
      'UPDATE_CLASS',
      'classes',
      id,
      { name: cleanName, teacher_id: parsedTeacherId },
      getRequestMeta(req)
    );
    return res.json({ id, name: cleanName, teacher_id: parsedTeacherId });
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

app.delete('/api/classes/:id', authenticateToken, requireRole('admin'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid class ID.' });

  try {
    const deleteClassTx = db.transaction(() => {
      const info = db.prepare('UPDATE classes SET is_deleted = 1 WHERE id = ? AND is_deleted = 0').run(id);
      if (info.changes === 0) return false;
      db.prepare('UPDATE students SET class_id = NULL WHERE class_id = ? AND is_deleted = 0').run(id);
      return true;
    });
    if (!deleteClassTx()) return res.status(404).json({ error: 'Class not found.' });

    db.logAudit(req.user.id, req.user.role, 'SOFT_DELETE_CLASS', 'classes', id, {}, getRequestMeta(req));
    return res.json({ success: true, id });
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

// -------------------------------------------------------------
// TEACHERS ENDPOINTS
// -------------------------------------------------------------
app.get('/api/teachers', authenticateToken, (req, res) => {
  const pg = parsePagination(req, 100, 500);
  if (pg.error) return res.status(400).json({ error: pg.error });

  try {
    let rows = [];
    let total = 0;

    if (req.user.role === 'admin') {
      total = db.prepare('SELECT COUNT(*) as c FROM teachers WHERE is_deleted = 0').get().c;
      rows = db
        .prepare('SELECT id, name, email, subject FROM teachers WHERE is_deleted = 0 ORDER BY id ASC LIMIT ? OFFSET ?')
        .all(pg.limit, pg.offset);
    } else if (req.user.role === 'teacher') {
      total = db.prepare('SELECT COUNT(*) as c FROM teachers WHERE id = ? AND is_deleted = 0').get(req.user.id).c;
      rows = db.prepare('SELECT id, name, email, subject FROM teachers WHERE id = ? AND is_deleted = 0').all(req.user.id);
    } else {
      const student = db.prepare('SELECT class_id FROM students WHERE id = ? AND is_deleted = 0').get(req.user.id);
      if (student && student.class_id) {
        const cls = db.prepare('SELECT teacher_id FROM classes WHERE id = ? AND is_deleted = 0').get(student.class_id);
        if (cls && cls.teacher_id) {
          rows = db
            .prepare('SELECT id, name, subject FROM teachers WHERE id = ? AND is_deleted = 0')
            .all(cls.teacher_id);
          total = rows.length;
        }
      }
    }

    res.setHeader('X-Total-Count', String(total));
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

app.post('/api/teachers', authenticateToken, requireRole('admin'), (req, res) => {
  const { name, email, password, subject } = req.body || {};
  const cleanName = typeof name === 'string' ? name.trim() : '';
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const cleanSubject = typeof subject === 'string' ? subject.trim().slice(0, 120) : '';

  if (!cleanName || cleanName.length > 120 || !isValidEmail(cleanEmail)) {
    return res.status(400).json({ error: 'Valid name and email are required.' });
  }

  const pwdCheck = db.validatePasswordStrength(password);
  if (!pwdCheck.valid) {
    return res.status(400).json({ error: pwdCheck.message });
  }

  try {
    const info = db
      .prepare(
        'INSERT INTO teachers (name, email, password, subject, token_version, must_change_password, is_deleted) VALUES (?, ?, ?, ?, 1, 1, 0)'
      )
      .run(cleanName, cleanEmail, db.hashPassword(password), cleanSubject);
    db.logAudit(
      req.user.id,
      req.user.role,
      'CREATE_TEACHER',
      'teachers',
      info.lastInsertRowid,
      { name: cleanName, email: cleanEmail },
      getRequestMeta(req)
    );
    return res.json({ id: info.lastInsertRowid, name: cleanName, email: cleanEmail, subject: cleanSubject });
  } catch (err) {
    return handleDbError(res, err, 'A teacher with that email already exists.');
  }
});

app.put('/api/teachers/:id', authenticateToken, requireRole('admin'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid teacher ID.' });

  const { name, email, password, subject } = req.body || {};
  const cleanName = typeof name === 'string' ? name.trim() : '';
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const cleanSubject = typeof subject === 'string' ? subject.trim().slice(0, 120) : '';

  if (!cleanName || cleanName.length > 120 || !isValidEmail(cleanEmail)) {
    return res.status(400).json({ error: 'Valid name and email are required.' });
  }

  if (password !== undefined && password !== null && password !== '') {
    const pwdCheck = db.validatePasswordStrength(password);
    if (!pwdCheck.valid) return res.status(400).json({ error: pwdCheck.message });
  }

  try {
    const existing = db.prepare('SELECT id, password FROM teachers WHERE id = ? AND is_deleted = 0').get(id);
    if (!existing) return res.status(404).json({ error: 'Teacher not found.' });

    const changingPwd = typeof password === 'string' && password.length > 0;
    const hashedPassword = changingPwd ? db.hashPassword(password) : existing.password;

    if (changingPwd) {
      db.prepare(
        'UPDATE teachers SET name = ?, email = ?, password = ?, subject = ?, token_version = token_version + 1, must_change_password = 1 WHERE id = ? AND is_deleted = 0'
      ).run(cleanName, cleanEmail, hashedPassword, cleanSubject, id);
    } else {
      db.prepare('UPDATE teachers SET name = ?, email = ?, subject = ? WHERE id = ? AND is_deleted = 0').run(
        cleanName,
        cleanEmail,
        cleanSubject,
        id
      );
    }

    db.logAudit(
      req.user.id,
      req.user.role,
      'UPDATE_TEACHER',
      'teachers',
      id,
      { name: cleanName, email: cleanEmail },
      getRequestMeta(req)
    );
    return res.json({ id, name: cleanName, email: cleanEmail, subject: cleanSubject });
  } catch (err) {
    return handleDbError(res, err, 'A teacher with that email already exists.');
  }
});

app.delete('/api/teachers/:id', authenticateToken, requireRole('admin'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid teacher ID.' });

  try {
    const deleteTeacherTx = db.transaction(() => {
      const info = db
        .prepare('UPDATE teachers SET is_deleted = 1, token_version = token_version + 1 WHERE id = ? AND is_deleted = 0')
        .run(id);
      if (info.changes === 0) return false;
      db.prepare('UPDATE classes SET teacher_id = NULL WHERE teacher_id = ? AND is_deleted = 0').run(id);
      return true;
    });
    if (!deleteTeacherTx()) return res.status(404).json({ error: 'Teacher not found.' });

    db.logAudit(req.user.id, req.user.role, 'SOFT_DELETE_TEACHER', 'teachers', id, {}, getRequestMeta(req));
    return res.json({ success: true, id });
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

// -------------------------------------------------------------
// STUDENTS ENDPOINTS
// -------------------------------------------------------------
app.get('/api/students', authenticateToken, (req, res) => {
  const pg = parsePagination(req, 100, 500);
  if (pg.error) return res.status(400).json({ error: pg.error });

  let classFilter = null;
  if (req.query.class_id !== undefined && req.query.class_id !== '') {
    classFilter = parsePositiveInt(req.query.class_id);
    if (!classFilter) return res.status(400).json({ error: 'Invalid class_id filter.' });
  }
  const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';

  try {
    const conditions = ['is_deleted = 0'];
    const params = [];

    if (req.user.role === 'teacher') {
      const assigned = db.prepare('SELECT id FROM classes WHERE teacher_id = ? AND is_deleted = 0').all(req.user.id);
      const classIds = assigned.map((c) => c.id);
      if (classIds.length === 0) {
        res.setHeader('X-Total-Count', '0');
        return res.json([]);
      }
      conditions.push(`class_id IN (${classIds.map(() => '?').join(',')})`);
      params.push(...classIds);
    } else if (req.user.role === 'student') {
      conditions.push('id = ?');
      params.push(req.user.id);
    }

    if (classFilter) {
      conditions.push('class_id = ?');
      params.push(classFilter);
    }
    if (search) {
      conditions.push('(LOWER(name) LIKE ? OR LOWER(email) LIKE ?)');
      params.push(`%${search}%`, `%${search}%`);
    }

    const whereSql = conditions.join(' AND ');
    const total = db.prepare(`SELECT COUNT(*) as c FROM students WHERE ${whereSql}`).get(...params).c;
    const rows = db
      .prepare(`SELECT id, name, email, class_id, phone FROM students WHERE ${whereSql} ORDER BY id ASC LIMIT ? OFFSET ?`)
      .all(...params, pg.limit, pg.offset);

    res.setHeader('X-Total-Count', String(total));
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

app.post('/api/students', authenticateToken, requireRole('admin'), (req, res) => {
  const { name, email, password, class_id, phone } = req.body || {};
  const cleanName = typeof name === 'string' ? name.trim() : '';
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const cleanPhone = typeof phone === 'string' ? phone.trim().slice(0, 30) : '';

  if (!cleanName || cleanName.length > 120 || !isValidEmail(cleanEmail)) {
    return res.status(400).json({ error: 'Valid name and email are required.' });
  }

  const pwdCheck = db.validatePasswordStrength(password);
  if (!pwdCheck.valid) {
    return res.status(400).json({ error: pwdCheck.message });
  }

  let parsedClassId = null;
  if (class_id !== undefined && class_id !== null && class_id !== '') {
    parsedClassId = parsePositiveInt(class_id);
    if (!parsedClassId) return res.status(400).json({ error: 'Invalid class_id.' });
    const cls = db.prepare('SELECT id FROM classes WHERE id = ? AND is_deleted = 0').get(parsedClassId);
    if (!cls) return res.status(404).json({ error: 'Assigned class not found.' });
  }

  try {
    const info = db
      .prepare(
        'INSERT INTO students (name, email, password, class_id, phone, token_version, must_change_password, is_deleted) VALUES (?, ?, ?, ?, ?, 1, 1, 0)'
      )
      .run(cleanName, cleanEmail, db.hashPassword(password), parsedClassId, cleanPhone);
    db.logAudit(
      req.user.id,
      req.user.role,
      'CREATE_STUDENT',
      'students',
      info.lastInsertRowid,
      { name: cleanName, email: cleanEmail },
      getRequestMeta(req)
    );
    return res.json({
      id: info.lastInsertRowid,
      name: cleanName,
      email: cleanEmail,
      class_id: parsedClassId,
      phone: cleanPhone
    });
  } catch (err) {
    return handleDbError(res, err, 'A student with that email already exists.');
  }
});

app.put('/api/students/:id', authenticateToken, requireRole('admin'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid student ID.' });

  const { name, email, password, class_id, phone } = req.body || {};
  const cleanName = typeof name === 'string' ? name.trim() : '';
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const cleanPhone = typeof phone === 'string' ? phone.trim().slice(0, 30) : '';

  if (!cleanName || cleanName.length > 120 || !isValidEmail(cleanEmail)) {
    return res.status(400).json({ error: 'Valid name and email are required.' });
  }

  if (password !== undefined && password !== null && password !== '') {
    const pwdCheck = db.validatePasswordStrength(password);
    if (!pwdCheck.valid) return res.status(400).json({ error: pwdCheck.message });
  }

  let parsedClassId = null;
  if (class_id !== undefined && class_id !== null && class_id !== '') {
    parsedClassId = parsePositiveInt(class_id);
    if (!parsedClassId) return res.status(400).json({ error: 'Invalid class_id.' });
    const cls = db.prepare('SELECT id FROM classes WHERE id = ? AND is_deleted = 0').get(parsedClassId);
    if (!cls) return res.status(404).json({ error: 'Assigned class not found.' });
  }

  try {
    const existing = db.prepare('SELECT id, password FROM students WHERE id = ? AND is_deleted = 0').get(id);
    if (!existing) return res.status(404).json({ error: 'Student not found.' });

    const changingPwd = typeof password === 'string' && password.length > 0;
    const hashedPassword = changingPwd ? db.hashPassword(password) : existing.password;

    if (changingPwd) {
      db.prepare(
        'UPDATE students SET name = ?, email = ?, password = ?, class_id = ?, phone = ?, token_version = token_version + 1, must_change_password = 1 WHERE id = ? AND is_deleted = 0'
      ).run(cleanName, cleanEmail, hashedPassword, parsedClassId, cleanPhone, id);
    } else {
      db.prepare('UPDATE students SET name = ?, email = ?, class_id = ?, phone = ? WHERE id = ? AND is_deleted = 0').run(
        cleanName,
        cleanEmail,
        parsedClassId,
        cleanPhone,
        id
      );
    }

    db.logAudit(
      req.user.id,
      req.user.role,
      'UPDATE_STUDENT',
      'students',
      id,
      { name: cleanName, email: cleanEmail },
      getRequestMeta(req)
    );
    return res.json({ id, name: cleanName, email: cleanEmail, class_id: parsedClassId, phone: cleanPhone });
  } catch (err) {
    return handleDbError(res, err, 'A student with that email already exists.');
  }
});

app.delete('/api/students/:id', authenticateToken, requireRole('admin'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid student ID.' });

  try {
    const info = db
      .prepare('UPDATE students SET is_deleted = 1, token_version = token_version + 1 WHERE id = ? AND is_deleted = 0')
      .run(id);
    if (info.changes === 0) return res.status(404).json({ error: 'Student not found.' });

    db.logAudit(req.user.id, req.user.role, 'SOFT_DELETE_STUDENT', 'students', id, {}, getRequestMeta(req));
    return res.json({ success: true, id });
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

// -------------------------------------------------------------
// ATTENDANCE ENDPOINTS (WITH OWNERSHIP SCOPING & ATOMIC TX)
// -------------------------------------------------------------
function validateAndNormalizeAttendanceItem(item) {
  if (!item || typeof item !== 'object') {
    return { error: 'Invalid attendance item.' };
  }
  const studentId = parsePositiveInt(item.student_id);
  const classId = parsePositiveInt(item.class_id);
  const date = typeof item.date === 'string' ? item.date.trim() : '';
  const status = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
  const remark = typeof item.remark === 'string' ? item.remark.trim().slice(0, 500) : '';

  if (!studentId || !classId || !date || !status) {
    return { error: 'Missing required attendance fields (student_id, class_id, date, status).' };
  }
  if (!isValidDate(date)) {
    return { error: 'Invalid date format. Expected YYYY-MM-DD.' };
  }
  if (!VALID_ATTENDANCE_STATUSES.has(status)) {
    return { error: 'Invalid attendance status. Must be present, absent, late, or excused.' };
  }

  return { value: { student_id: studentId, class_id: classId, date, status, remark } };
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function authorizeAndUpsertAttendance(items, user, meta) {
  const findClass = db.prepare('SELECT id, teacher_id FROM classes WHERE id = ? AND is_deleted = 0');
  const findStudent = db.prepare('SELECT id, class_id FROM students WHERE id = ? AND is_deleted = 0');
  const findExisting = db.prepare(
    'SELECT id FROM attendance WHERE student_id = ? AND date = ? AND is_deleted = 0'
  );
  const updateAtt = db.prepare('UPDATE attendance SET status = ?, remark = ?, class_id = ? WHERE id = ?');
  const insertAtt = db.prepare(
    'INSERT INTO attendance (student_id, class_id, date, status, remark, is_deleted) VALUES (?, ?, ?, ?, ?, 0)'
  );

  const tx = db.transaction((records) => {
    const results = [];
    for (const item of records) {
      const cls = findClass.get(item.class_id);
      if (!cls) {
        throw new HttpError(user.role === 'teacher' ? 403 : 404, 'Target class not found or unauthorized.');
      }
      if (user.role === 'teacher' && cls.teacher_id !== user.id) {
        db.logAudit(
          user.id,
          user.role,
          'ROLE_DENIED',
          'attendance',
          item.class_id,
          { reason: 'Unassigned class attendance write', class_id: item.class_id },
          meta
        );
        throw new HttpError(403, 'You are not assigned to this class.');
      }

      const student = findStudent.get(item.student_id);
      if (!student || student.class_id !== item.class_id) {
        if (user.role === 'teacher') {
          db.logAudit(
            user.id,
            user.role,
            'ROLE_DENIED',
            'attendance',
            item.student_id,
            { reason: 'Student does not belong to class', student_id: item.student_id, class_id: item.class_id },
            meta
          );
          throw new HttpError(403, 'Student does not belong to the specified class.');
        }
        throw new HttpError(400, 'Student does not exist or is not enrolled in the specified class.');
      }

      const existing = findExisting.get(item.student_id, item.date);
      if (existing) {
        updateAtt.run(item.status, item.remark, item.class_id, existing.id);
        results.push({ id: existing.id, ...item, updated: true });
      } else {
        const info = insertAtt.run(item.student_id, item.class_id, item.date, item.status, item.remark);
        results.push({ id: info.lastInsertRowid, ...item, updated: false });
      }
    }
    return results;
  });

  return tx(items);
}

app.get('/api/attendance', authenticateToken, (req, res) => {
  const pg = parsePagination(req, 100, 500);
  if (pg.error) return res.status(400).json({ error: pg.error });

  let classFilter = null;
  if (req.query.class_id !== undefined && req.query.class_id !== '') {
    classFilter = parsePositiveInt(req.query.class_id);
    if (!classFilter) return res.status(400).json({ error: 'Invalid class_id filter.' });
  }
  const dateFilter = typeof req.query.date === 'string' && req.query.date ? req.query.date.trim() : null;
  if (dateFilter && !isValidDate(dateFilter)) return res.status(400).json({ error: 'Invalid date filter.' });

  const fromFilter = typeof req.query.from === 'string' && req.query.from ? req.query.from.trim() : null;
  if (fromFilter && !isValidDate(fromFilter)) return res.status(400).json({ error: 'Invalid from date filter.' });

  const toFilter = typeof req.query.to === 'string' && req.query.to ? req.query.to.trim() : null;
  if (toFilter && !isValidDate(toFilter)) return res.status(400).json({ error: 'Invalid to date filter.' });

  const statusFilter =
    typeof req.query.status === 'string' && req.query.status ? req.query.status.trim().toLowerCase() : null;
  if (statusFilter && !VALID_ATTENDANCE_STATUSES.has(statusFilter)) {
    return res.status(400).json({ error: 'Invalid status filter.' });
  }

  try {
    const conditions = ['is_deleted = 0'];
    const params = [];

    if (req.user.role === 'teacher') {
      const assigned = db.prepare('SELECT id FROM classes WHERE teacher_id = ? AND is_deleted = 0').all(req.user.id);
      const classIds = assigned.map((c) => c.id);
      if (classIds.length === 0) {
        res.setHeader('X-Total-Count', '0');
        return res.json([]);
      }
      conditions.push(`class_id IN (${classIds.map(() => '?').join(',')})`);
      params.push(...classIds);
    } else if (req.user.role === 'student') {
      conditions.push('student_id = ?');
      params.push(req.user.id);
    }

    if (classFilter) {
      conditions.push('class_id = ?');
      params.push(classFilter);
    }
    if (dateFilter) {
      conditions.push('date = ?');
      params.push(dateFilter);
    }
    if (fromFilter) {
      conditions.push('date >= ?');
      params.push(fromFilter);
    }
    if (toFilter) {
      conditions.push('date <= ?');
      params.push(toFilter);
    }
    if (statusFilter) {
      conditions.push('status = ?');
      params.push(statusFilter);
    }

    const whereSql = conditions.join(' AND ');
    const total = db.prepare(`SELECT COUNT(*) as c FROM attendance WHERE ${whereSql}`).get(...params).c;
    const rows = db
      .prepare(
        `SELECT id, student_id, class_id, date, status, remark FROM attendance WHERE ${whereSql} ORDER BY date DESC, id DESC LIMIT ? OFFSET ?`
      )
      .all(...params, pg.limit, pg.offset);

    res.setHeader('X-Total-Count', String(total));
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

app.post('/api/attendance', authenticateToken, requireRole('admin', 'teacher'), (req, res) => {
  const validated = validateAndNormalizeAttendanceItem(req.body);
  if (validated.error) {
    return res.status(400).json({ error: validated.error });
  }

  try {
    const meta = getRequestMeta(req);
    const [saved] = authorizeAndUpsertAttendance([validated.value], req.user, meta);
    db.logAudit(
      req.user.id,
      req.user.role,
      saved.updated ? 'UPDATE_ATTENDANCE' : 'CREATE_ATTENDANCE',
      'attendance',
      saved.id,
      { student_id: saved.student_id, class_id: saved.class_id, status: saved.status },
      meta
    );
    return res.json({
      id: saved.id,
      student_id: saved.student_id,
      class_id: saved.class_id,
      date: saved.date,
      status: saved.status,
      remark: saved.remark
    });
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message });
    }
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

app.post('/api/attendance/bulk', authenticateToken, requireRole('admin', 'teacher'), (req, res) => {
  const records = Array.isArray(req.body)
    ? req.body
    : req.body && Array.isArray(req.body.records)
      ? req.body.records
      : null;
  if (!Array.isArray(records) || records.length === 0 || records.length > 500) {
    return res.status(400).json({ error: 'Array of 1 to 500 attendance records required.' });
  }

  const normalized = [];
  for (const item of records) {
    const validated = validateAndNormalizeAttendanceItem(item);
    if (validated.error) {
      return res.status(400).json({ error: validated.error });
    }
    normalized.push(validated.value);
  }

  try {
    const meta = getRequestMeta(req);
    const results = authorizeAndUpsertAttendance(normalized, req.user, meta);
    db.logAudit(
      req.user.id,
      req.user.role,
      'BULK_ATTENDANCE_RECORDED',
      'attendance',
      null,
      { count: results.length },
      meta
    );
    return res.json({ success: true, count: results.length });
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message });
    }
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

// -------------------------------------------------------------
// ACADEMIC TERMS & AUDIT LOGS ENDPOINTS
// -------------------------------------------------------------
app.get('/api/academic-years', authenticateToken, (req, res) => {
  try {
    const years = db.prepare('SELECT id, name, start_date, end_date, is_active FROM academic_years ORDER BY id DESC').all();
    const semesters = db
      .prepare('SELECT id, academic_year_id, name, start_date, end_date FROM semesters ORDER BY id ASC')
      .all();
    return res.json({ academic_years: years, semesters });
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

app.get('/api/audit-logs', authenticateToken, requireRole('admin'), (req, res) => {
  const pg = parsePagination(req, 100, 200);
  if (pg.error) return res.status(400).json({ error: pg.error });

  try {
    const total = db.prepare('SELECT COUNT(*) as c FROM audit_logs').get().c;
    const logs = db
      .prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ? OFFSET ?')
      .all(pg.limit, pg.offset);
    res.setHeader('X-Total-Count', String(total));
    return res.json(logs);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

// -------------------------------------------------------------
// CSV EXPORT ENDPOINTS (ADMIN ONLY + FORMULA-INJECTION SAFE)
// -------------------------------------------------------------
app.get('/api/export/attendance.csv', authenticateToken, requireRole('admin'), (req, res) => {
  try {
    const attendance = db.prepare('SELECT * FROM attendance WHERE is_deleted = 0 ORDER BY date DESC, id DESC').all();
    const students = db.prepare('SELECT id, name, email FROM students').all();
    const classes = db.prepare('SELECT id, name FROM classes').all();
    const studentMap = new Map(students.map((s) => [s.id, s]));
    const classMap = new Map(classes.map((c) => [c.id, c]));

    let csv = 'ID,Student Name,Student Email,Class,Date,Status,Remark\n';
    for (const a of attendance) {
      const s = studentMap.get(a.student_id) || { name: 'Unknown', email: '' };
      const c = classMap.get(a.class_id) || { name: 'Unknown' };
      csv +=
        [a.id, s.name, s.email, c.name, a.date, a.status, a.remark || ''].map(sanitizeCsvCell).join(',') + '\n';
    }

    db.logAudit(req.user.id, req.user.role, 'EXPORT_ATTENDANCE_CSV', 'attendance', null, { count: attendance.length }, getRequestMeta(req));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="attendance_records.csv"');
    return res.status(200).send(csv);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

app.get('/api/export/students.csv', authenticateToken, requireRole('admin'), (req, res) => {
  try {
    const students = db.prepare('SELECT id, name, email, class_id, phone FROM students WHERE is_deleted = 0 ORDER BY id ASC').all();
    const classes = db.prepare('SELECT id, name FROM classes').all();
    const classMap = new Map(classes.map((c) => [c.id, c]));

    let csv = 'ID,Name,Email,Class,Phone\n';
    for (const s of students) {
      const c = classMap.get(s.class_id) || { name: 'Unassigned' };
      csv += [s.id, s.name, s.email, c.name, s.phone || ''].map(sanitizeCsvCell).join(',') + '\n';
    }

    db.logAudit(req.user.id, req.user.role, 'EXPORT_STUDENTS_CSV', 'students', null, { count: students.length }, getRequestMeta(req));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="students_list.csv"');
    return res.status(200).send(csv);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

app.get('/api/export/teachers.csv', authenticateToken, requireRole('admin'), (req, res) => {
  try {
    const teachers = db.prepare('SELECT id, name, email, subject FROM teachers WHERE is_deleted = 0 ORDER BY id ASC').all();

    let csv = 'ID,Name,Email,Subject\n';
    for (const t of teachers) {
      csv += [t.id, t.name, t.email, t.subject || ''].map(sanitizeCsvCell).join(',') + '\n';
    }

    db.logAudit(req.user.id, req.user.role, 'EXPORT_TEACHERS_CSV', 'teachers', null, { count: teachers.length }, getRequestMeta(req));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="teachers_list.csv"');
    return res.status(200).send(csv);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

// Handle CORS / JSON parse errors cleanly
app.use((err, req, res, next) => {
  if (err && err.message === 'CORS origin not allowed') {
    return res.status(403).json({ success: false, message: 'Origin not allowed by CORS policy.' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, message: 'Invalid JSON request body.' });
  }
  return next(err);
});

let serverInstance = null;

function shutdown(signal) {
  console.log(`Received ${signal}. Shutting down gracefully...`);
  const closeDb = () => {
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch (e) {}
    try {
      db.close();
    } catch (e) {}
    process.exit(0);
  };
  if (serverInstance) {
    serverInstance.close(closeDb);
  } else {
    closeDb();
  }
}

if (process.env.NODE_ENV !== 'test' && require.main === module) {
  serverInstance = app.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
  });
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

module.exports = app;
