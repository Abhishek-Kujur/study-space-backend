// PR2: Scheduled retention cleanup script (run via cron / Render cron job).
// Usage: npx tsx src/scripts/retention-cleanup.ts
import crypto from "crypto";
import type { RowDataPacket } from "mysql2/promise";
import pool from "../db";
import { logger } from "../utils/logger";

const RETENTION_DAYS = Math.max(
  30,
  Number.parseInt(process.env.RETENTION_DAYS || "90", 10) || 90,
);

async function run(): Promise<void> {
  // 1. Delete expired password reset tokens
  const [resetRes]: any = await pool.query(
    "DELETE FROM password_resets WHERE expires_at < NOW()",
  );

  // 2. Anonymize soft-deleted users older than RETENTION_DAYS
  const [staleUsers] = await pool.query<RowDataPacket[]>(
    `SELECT id FROM users
     WHERE deleted_at IS NOT NULL
       AND anonymized_at IS NULL
       AND deleted_at < DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [RETENTION_DAYS],
  );

  for (const row of staleUsers) {
    const id = Number(row.id);
    const anonymizedEmail = `deleted-${id}-${crypto.randomBytes(4).toString("hex")}@anonymized.local`;
    const unusableHash = `ERASED_${crypto.randomBytes(32).toString("hex")}`;
    await pool.query(
      `UPDATE users
       SET name = 'Deleted User',
           email = ?,
           password_hash = ?,
           token_version = token_version + 1,
           anonymized_at = NOW()
       WHERE id = ?`,
      [anonymizedEmail, unusableHash, id],
    );
  }

  logger.info("retention_cleanup_complete", {
    expired_resets_deleted: Number(resetRes?.affectedRows ?? 0),
    users_anonymized: staleUsers.length,
    retention_days: RETENTION_DAYS,
  });

  await pool.end();
}

run().catch((err) => {
  logger.error("retention_cleanup_failed", { error: err?.message });
  process.exit(1);
});
