// backend/src/scripts/migrate.ts
// Idempotent migration: creates new tables, adds missing columns, and creates composite indexes.
// Run with: npm run db:migrate

import mysql from 'mysql2/promise';
import { databaseOptions } from '../db';
import type { RowDataPacket } from 'mysql2/promise';

async function run() {
  const connection = await mysql.createConnection({ ...databaseOptions, multipleStatements: true });

  const sql = `
    SET FOREIGN_KEY_CHECKS = 0;

    -- password_resets
    CREATE TABLE IF NOT EXISTS password_resets (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      user_id INT UNSIGNED NOT NULL,
      token VARCHAR(255) NOT NULL UNIQUE,
      expires_at DATETIME NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

    -- library_closures
    CREATE TABLE IF NOT EXISTS library_closures (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      closure_date DATE NOT NULL UNIQUE,
      reason VARCHAR(255) NOT NULL,
      created_by INT UNSIGNED NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

    -- wallet_transactions
    CREATE TABLE IF NOT EXISTS wallet_transactions (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      user_id INT UNSIGNED NOT NULL,
      amount DECIMAL(10,2) NOT NULL,
      type ENUM('closure_credit','booking_deduction','refund_payout') NOT NULL,
      status ENUM('completed','pending_payout','rejected') NOT NULL,
      description VARCHAR(255) NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

    -- notices
    CREATE TABLE IF NOT EXISTS notices (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      title VARCHAR(150) NOT NULL,
      content TEXT NOT NULL,
      target_user_id INT UNSIGNED NULL,
      created_by INT UNSIGNED NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      FOREIGN KEY (target_user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

    -- maintenance_requests
    CREATE TABLE IF NOT EXISTS maintenance_requests (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      seat_id INT UNSIGNED NOT NULL,
      user_id INT UNSIGNED NOT NULL,
      issue_description TEXT NOT NULL,
      status ENUM('open','resolved') NOT NULL DEFAULT 'open',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      FOREIGN KEY (seat_id) REFERENCES seats(id) ON DELETE RESTRICT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

    SET FOREIGN_KEY_CHECKS = 1;
  `;

  await connection.query(sql);
  console.log('✅ Tables created/verified.');

  // Add missing columns idempotently across MySQL and MariaDB versions.
  const alterStatements = [
    { table: 'users', column: 'credit_balance', definition: 'DECIMAL(10,2) NOT NULL DEFAULT 0.00' },
    { table: 'users', column: 'deleted_at', definition: 'DATETIME NULL' },
    { table: 'pricing_plans', column: 'start_time', definition: 'VARCHAR(20) NULL' },
    { table: 'pricing_plans', column: 'end_time', definition: 'VARCHAR(20) NULL' },
    { table: 'subscriptions', column: 'amount_paid', definition: 'DECIMAL(10,2) NOT NULL DEFAULT 0.00' },
  ];

  for (const item of alterStatements) {
    const [columns] = await connection.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [item.table, item.column]
    );
    if (columns.length === 0) {
      await connection.query(
        `ALTER TABLE \`${item.table}\` ADD COLUMN \`${item.column}\` ${item.definition}`
      );
    }
  }
  console.log('✅ ALTER TABLE columns verified.');

  // One-time idempotent normalization: align legacy second_half 22:00:00 / 10:00 PM rows with 08:00 PM (20:00:00)
  await connection.query(
    `UPDATE pricing_plans
     SET end_time = '20:00:00'
     WHERE shift_type = 'second_half' AND end_time = '22:00:00'`
  );
  await connection.query(
    `UPDATE pricing_plans
     SET end_time = '08:00 PM'
     WHERE shift_type = 'second_half' AND end_time = '10:00 PM'`
  );
  // Fill only NULL start/end times on legacy rows without overwriting manual Admin edits
  await connection.query(
    `UPDATE pricing_plans
     SET
       start_time = COALESCE(start_time, CASE shift_type WHEN 'second_half' THEN '02:00 PM' ELSE '08:00 AM' END),
       end_time   = COALESCE(end_time, CASE shift_type WHEN 'first_half' THEN '02:00 PM' ELSE '08:00 PM' END)
     WHERE start_time IS NULL OR end_time IS NULL`
  );
  console.log('✅ Shift timing normalization verified.');

  // Add composite & full-text scaling indexes idempotently via information_schema.STATISTICS.
  const scalingIndexes: Array<{
    table: string;
    name: string;
    columns: string;
    indexType?: 'INDEX' | 'FULLTEXT INDEX';
  }> = [
    {
      table: 'seat_allocations',
      name: 'idx_alloc_seat_date_shift',
      columns: '`seat_id`, `allocation_date`, `shift`',
    },
    {
      table: 'seat_allocations',
      name: 'idx_alloc_sub_date',
      columns: '`subscription_id`, `allocation_date`',
    },
    {
      table: 'seat_allocations',
      name: 'idx_allocations_date_seat_shift',
      columns: '`allocation_date`, `seat_id`, `shift`',
    },
    {
      table: 'subscriptions',
      name: 'idx_sub_user_dates',
      columns: '`user_id`, `start_date`, `end_date`',
    },
    {
      table: 'subscriptions',
      name: 'idx_subscriptions_user_dates',
      columns: '`user_id`, `start_date`, `end_date`',
    },
    {
      table: 'subscriptions',
      name: 'idx_subscriptions_created_at',
      columns: '`created_at`',
    },
    {
      table: 'users',
      name: 'idx_users_role_deleted_created',
      columns: '`role`, `deleted_at`, `created_at`',
    },
    {
      table: 'users',
      name: 'ft_users_name_email',
      columns: '`name`, `email`',
      indexType: 'FULLTEXT INDEX',
    },
  ];

  for (const idx of scalingIndexes) {
    const [existing] = await connection.query<RowDataPacket[]>(
      `SELECT INDEX_NAME FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
       LIMIT 1`,
      [idx.table, idx.name]
    );
    if (existing.length === 0) {
      if (idx.indexType === 'FULLTEXT INDEX') {
        await connection.query(
          `CREATE FULLTEXT INDEX \`${idx.name}\` ON \`${idx.table}\` (${idx.columns})`
        );
      } else {
        await connection.query(
          `CREATE INDEX \`${idx.name}\` ON \`${idx.table}\` (${idx.columns})`
        );
      }
    }
  }
  console.log('✅ Scaling indexes verified.');

  console.log('✅ Migration complete – all tables, columns, and scaling indexes are present.');
  await connection.end();
}

run().catch(err => {
  console.error('❌ Migration failed:', err);
  process.exit(1);
});
