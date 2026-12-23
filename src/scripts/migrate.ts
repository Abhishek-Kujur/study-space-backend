// backend/src/scripts/migrate.ts
// Lightweight versioned SQL migration runner backed by schema_migrations.
// Run with: npm run db:migrate

import fs from "fs";
import path from "path";
import mysql, { type Connection, type RowDataPacket } from "mysql2/promise";
import { databaseOptions } from "../db";

async function ensureColumn(
  conn: Connection,
  table: string,
  column: string,
  definition: string,
): Promise<void> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
    [table, column],
  );
  if (rows.length === 0) {
    await conn.query(
      `ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`,
    );
  }
}

async function ensureIndex(
  conn: Connection,
  table: string,
  indexName: string,
  ddl: string,
): Promise<void> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT INDEX_NAME FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
    [table, indexName],
  );
  if (rows.length === 0) {
    await conn.query(ddl);
  }
}

async function ensureCheckConstraint(
  conn: Connection,
  table: string,
  constraintName: string,
  expression: string,
): Promise<void> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ? AND CONSTRAINT_TYPE = 'CHECK'
     LIMIT 1`,
    [table, constraintName],
  );
  if (rows.length === 0) {
    await conn.query(
      `ALTER TABLE \`${table}\` ADD CONSTRAINT \`${constraintName}\` CHECK (${expression})`,
    );
  }
}

async function runPhase2aHardeningColumns(conn: Connection): Promise<void> {
  // Legacy columns (for databases initialized before 001_initial_schema.sql)
  await ensureColumn(
    conn,
    "users",
    "credit_balance",
    "DECIMAL(10,2) NOT NULL DEFAULT 0.00",
  );
  await ensureColumn(conn, "users", "deleted_at", "DATETIME NULL");
  await ensureColumn(conn, "pricing_plans", "start_time", "VARCHAR(20) NULL");
  await ensureColumn(conn, "pricing_plans", "end_time", "VARCHAR(20) NULL");
  await ensureColumn(
    conn,
    "subscriptions",
    "amount_paid",
    "DECIMAL(10,2) NOT NULL DEFAULT 0.00",
  );

  // D1: Fix payout approval crash on fresh DB
  await ensureColumn(
    conn,
    "wallet_transactions",
    "updated_at",
    "TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP",
  );

  // S3: Separation of duties tracking on wallet_transactions
  await ensureColumn(
    conn,
    "wallet_transactions",
    "processed_by",
    "INT UNSIGNED NULL",
  );
  await ensureColumn(
    conn,
    "wallet_transactions",
    "source_closure_id",
    "INT UNSIGNED NULL",
  );

  // S7: JWT invalidation on password change
  await ensureColumn(
    conn,
    "users",
    "token_version",
    "INT UNSIGNED NOT NULL DEFAULT 0",
  );
  await ensureColumn(conn, "users", "password_changed_at", "DATETIME NULL");

  // S8: Hashed password reset tokens (clear legacy plaintext tokens)
  await ensureColumn(conn, "password_resets", "token_hash", "CHAR(64) NULL");
  await ensureIndex(
    conn,
    "password_resets",
    "uq_password_resets_token_hash",
    "CREATE UNIQUE INDEX `uq_password_resets_token_hash` ON `password_resets` (`token_hash`)",
  );
  await conn.query("DELETE FROM `password_resets` WHERE `token_hash` IS NULL");

  // D3: Money CHECK constraints (MySQL 8+)
  await ensureCheckConstraint(
    conn,
    "users",
    "chk_users_credit_balance_nonneg",
    "`credit_balance` >= 0",
  );
  await ensureCheckConstraint(
    conn,
    "pricing_plans",
    "chk_pricing_plans_price_pos",
    "`price` > 0",
  );
  await ensureCheckConstraint(
    conn,
    "subscriptions",
    "chk_subscriptions_amount_paid_nonneg",
    "`amount_paid` >= 0",
  );
}

async function runPhase2bColumns(conn: Connection): Promise<void> {
  // S5: Pending seat-hold expiry and payment method tracking
  await ensureColumn(conn, "subscriptions", "hold_expires_at", "DATETIME NULL");
  await ensureColumn(
    conn,
    "subscriptions",
    "payment_method",
    "ENUM('razorpay', 'pay_at_desk', 'wallet') NOT NULL DEFAULT 'pay_at_desk'",
  );
  await ensureColumn(
    conn,
    "subscriptions",
    "wallet_discount",
    "DECIMAL(10,2) NOT NULL DEFAULT 0.00",
  );

  // PR1 & PR2: DPDP Act 2023 consent & anonymization timestamps
  await ensureColumn(conn, "users", "consent_accepted_at", "DATETIME NULL");
  await ensureColumn(conn, "users", "anonymized_at", "DATETIME NULL");
}

async function runPhase2cColumns(conn: Connection): Promise<void> {
  // P4: Multi-tenant library_id scoping (default 1 = seeded Main Library)
  const tenantTables = [
    "users",
    "seats",
    "pricing_plans",
    "subscriptions",
    "library_closures",
    "notices",
  ];
  for (const table of tenantTables) {
    await ensureColumn(
      conn,
      table,
      "library_id",
      "INT UNSIGNED NOT NULL DEFAULT 1",
    );
    await ensureIndex(
      conn,
      table,
      `idx_${table}_library_id`,
      `CREATE INDEX \`idx_${table}_library_id\` ON \`${table}\` (\`library_id\`)`,
    );
  }
}

async function run(): Promise<void> {
  const connection = await mysql.createConnection({
    ...databaseOptions,
    multipleStatements: true,
  });

  try {
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`schema_migrations\` (
        \`version\`    VARCHAR(100) NOT NULL,
        \`applied_at\` TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`version\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    const [appliedRows] = await connection.query<RowDataPacket[]>(
      "SELECT version FROM schema_migrations",
    );
    const applied = new Set(appliedRows.map((row) => String(row.version)));

    const migrationsDir = path.resolve(__dirname, "../../migrations");
    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const file of files) {
      if (applied.has(file)) {
        console.log(`⏭️  Skipping already applied migration: ${file}`);
        continue;
      }

      const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      await connection.query("SET FOREIGN_KEY_CHECKS = 0;");
      try {
        await connection.query(sql);
        if (file === "002_phase2a_hardening.sql") {
          await runPhase2aHardeningColumns(connection);
        }
      } finally {
        await connection.query("SET FOREIGN_KEY_CHECKS = 1;");
      }

      await connection.query(
        "INSERT INTO schema_migrations (version) VALUES (?)",
        [file],
      );
      console.log(`✅ Applied migration: ${file}`);
    }

    // Ensure Phase 2A, 2B & 2C idempotent columns/constraints exist even if legacy DB
    await runPhase2aHardeningColumns(connection);
    await runPhase2bColumns(connection);
    await runPhase2cColumns(connection);

    console.log("✅ Migration complete — schema_migrations is up to date.");
  } finally {
    await connection.end();
  }
}

run().catch((err) => {
  console.error("❌ Migration failed:", err);
  process.exit(1);
});
