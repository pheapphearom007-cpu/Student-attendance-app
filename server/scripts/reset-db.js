require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const db = require('../db');

function resetDatabase() {
  const purge = db.transaction(() => {
    db.prepare('DELETE FROM password_reset_tokens').run();
    db.prepare('DELETE FROM attendance').run();
    db.prepare('DELETE FROM students').run();
    db.prepare('DELETE FROM classes').run();
    db.prepare('DELETE FROM teachers').run();
    db.prepare('DELETE FROM admin').run();
    db.prepare('DELETE FROM semesters').run();
    db.prepare('DELETE FROM academic_years').run();
    db.prepare('DELETE FROM audit_logs').run();
    db.prepare('DELETE FROM system_settings').run();
    db.prepare('DELETE FROM sqlite_sequence').run();
  });

  purge();
  db.exec('VACUUM;');

  const bootstrapResult = db.bootstrapInitialAdminFromEnv();
  console.log('Database reset complete. All demo and leftover test records removed.');
  if (bootstrapResult.bootstrapped) {
    console.log(`Bootstrapped initial admin from environment: ${bootstrapResult.email}`);
  } else {
    console.log('No admin seeded. Configure INITIAL_ADMIN_* env vars or use POST /api/auth/setup.');
  }
}

resetDatabase();
db.close();
