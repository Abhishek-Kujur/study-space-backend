// scripts/db-init.js
// Applies schema.sql to the configured MySQL database using the
// mysql2 driver that is already installed — no mysql CLI required.
// Usage: node scripts/db-init.js  (or via: npm run db:init)

const mysql = require('mysql2/promise');
const path  = require('path');
const fs    = require('fs');

// ── Load .env manually (no extra deps) ──────────────────────
const envPath = path.resolve(__dirname, '../.env');
if (!fs.existsSync(envPath)) {
  console.error('❌  .env file not found at', envPath);
  process.exit(1);
}
fs.readFileSync(envPath, 'utf8')
  .split('\n')
  .forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) return;
    const key   = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  });

const {
  DB_HOST     = 'localhost',
  DB_PORT     = '3306',
  DB_USER,
  DB_PASSWORD = '',
  DB_NAME,
} = process.env;

if (!DB_USER || !DB_NAME) {
  console.error('❌  DB_USER and DB_NAME must be set in .env');
  process.exit(1);
}

// ── Split schema into individual statements ──────────────────
const schemaPath = path.resolve(__dirname, '../schema.sql');
const rawSql     = fs.readFileSync(schemaPath, 'utf8');

// 1. Strip all single-line SQL comments (-- ...) before splitting.
//    This prevents comment prose containing semicolons from being
//    treated as statement boundaries.
const stripped = rawSql
  .split('\n')
  .map((line) => {
    const commentIdx = line.indexOf('--');
    return commentIdx === -1 ? line : line.slice(0, commentIdx);
  })
  .join('\n');

// 2. Split on semicolons, trim, drop empty chunks.
const statements = stripped
  .split(';')
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

// ── Run statements ───────────────────────────────────────────
(async () => {
  const conn = await mysql.createConnection({
    host:     DB_HOST,
    port:     Number(DB_PORT),
    user:     DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME,
    multipleStatements: false, // execute one at a time for clear errors
  });

  console.log(`🚀  Applying schema to '${DB_NAME}' on ${DB_HOST}:${DB_PORT} …\n`);

  for (const stmt of statements) {
    // Skip pure-comment blocks that survived the split
    const firstMeaningfulLine = stmt
      .split('\n')
      .find((l) => l.trim() && !l.trim().startsWith('--'));
    if (!firstMeaningfulLine) continue;

    try {
      await conn.query(stmt);
      // Print just the first meaningful line as a progress indicator
      console.log(`  ✓  ${firstMeaningfulLine.trim().slice(0, 80)}`);
    } catch (err) {
      console.error(`\n❌  Statement failed:\n${stmt}\n\nError: ${err.message}`);
      await conn.end();
      process.exit(1);
    }
  }

  // ── Seed: default Admin user ─────────────────────────────────
  // Password: Admin@123  (bcrypt, 12 rounds)
  // Uses INSERT IGNORE so re-running db:init is idempotent.
  const ADMIN_HASH = '$2b$12$TMhi8NemFMPAA4CoYMpkNuNrFh..tGIwsqQRJUBO1YWTKZX8wiSA.';
  const seedAdmin = `
    INSERT IGNORE INTO users (name, email, password_hash, role, status)
    VALUES ('Admin', 'admin@library.com', '${ADMIN_HASH}', 'admin', 'active')
  `;

  try {
    await conn.query(seedAdmin);
    console.log('  ✓  Seeded default admin user (admin@library.com)');
  } catch (err) {
    console.error('❌  Admin seed failed:', err.message);
    await conn.end();
    process.exit(1);
  }

  await conn.end();
  console.log('\n✅  Schema applied and seed data ready.');
  console.log('    Admin credentials → email: admin@library.com  |  password: Admin@123');
})();
