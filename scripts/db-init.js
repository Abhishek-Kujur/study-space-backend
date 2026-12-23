// scripts/db-init.js
// Applies schema.sql to the configured MySQL database using the
// mysql2 driver that is already installed — no mysql CLI required.
// Usage: node scripts/db-init.js  (or via: npm run db:init)

const mysql = require('mysql2/promise');
const path  = require('path');
const fs    = require('fs');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const {
  DB_HOST     = 'localhost',
  DB_PORT     = '3306',
  DB_USER,
  DB_PASSWORD = '',
  DB_NAME,
} = process.env;

if (!DB_USER || !DB_NAME) {
  console.error('❌  DB_USER and DB_NAME must be set');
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
  const sslConfig =
    process.env.DB_SSL === 'true'
      ? {
          rejectUnauthorized: true,
          ...(process.env.DB_SSL_CA ? { ca: fs.readFileSync(process.env.DB_SSL_CA, 'utf8') } : {}),
          ...(process.env.DB_SSL_CA_PEM
            ? { ca: process.env.DB_SSL_CA_PEM.replace(/\\n/g, '\n') }
            : {}),
        }
      : undefined;

  const conn = await mysql.createConnection({
    host:     DB_HOST,
    port:     Number(DB_PORT),
    user:     DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME,
    ssl: sslConfig,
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

  // ── Seed: initial Admin user (S6: require SEED_ADMIN_PASSWORD, never hardcode) ──
  const adminEmail = (process.env.SEED_ADMIN_EMAIL || 'admin@library.com').trim().toLowerCase();
  const [existingAdmins] = await conn.query(
    'SELECT id FROM users WHERE email = ? LIMIT 1',
    [adminEmail]
  );

  if (existingAdmins.length === 0) {
    const adminPassword = process.env.SEED_ADMIN_PASSWORD;
    if (!adminPassword || adminPassword.length < 10) {
      console.error('❌  SEED_ADMIN_PASSWORD (min 10 chars) must be set to create the initial admin user.');
      await conn.end();
      process.exit(1);
    }
    const bcrypt = require('bcrypt');
    const adminHash = await bcrypt.hash(adminPassword, 12);
    try {
      await conn.query(
        `INSERT INTO users (name, email, password_hash, role, status)
         VALUES ('Admin', ?, ?, 'admin', 'active')`,
        [adminEmail, adminHash]
      );
      console.log(`  ✓  Seeded initial admin user (${adminEmail})`);
    } catch (err) {
      console.error('❌  Admin seed failed:', err.message);
      await conn.end();
      process.exit(1);
    }
  } else {
    console.log(`  ℹ  Admin user (${adminEmail}) already exists, skipping.`);
  }

  await conn.end();
  console.log('\n✅  Schema applied and seed data ready.');
})();
