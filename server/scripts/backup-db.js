require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const dbPath = process.env.DB_PATH || path.join(__dirname, '../attendance.db');
const backupDir = process.env.BACKUP_DIR || path.join(__dirname, '../backups');

async function runBackup() {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database file not found at ${dbPath}`);
  }
  fs.mkdirSync(backupDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const destPath = path.join(backupDir, `attendance-${stamp}.db`);

  const sourceDb = new Database(dbPath, { readonly: true });
  try {
    await sourceDb.backup(destPath);
    console.log(`Database backup created: ${destPath}`);
  } finally {
    sourceDb.close();
  }
}

runBackup().catch((err) => {
  console.error('Database backup failed:', err.message);
  process.exit(1);
});
