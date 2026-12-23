import crypto from "crypto";
import { Request, Response, NextFunction } from "express";
import type { RowDataPacket } from "mysql2/promise";
import pool from "../db";
import { withTransaction } from "../utils/withTransaction";
import { recordAuditLog } from "../services/auditService";

/**
 * PR2: GET /api/me/export — Authenticated user exports their personal data (DPDP Act 2023).
 */
export const exportMyData = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const userId = req.user!.id;

    const [[userRows], [bookings], [wallet], [maintenance], [notices]] =
      await Promise.all([
        pool.query<RowDataPacket[]>(
          `SELECT id, name, email, role, status, credit_balance, consent_accepted_at, created_at, updated_at
         FROM users WHERE id = ? LIMIT 1`,
          [userId],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT id, seat_id, pricing_plan_id, start_date, end_date, shift, payment_status, payment_method, amount_paid, created_at
         FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC`,
          [userId],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT id, amount, type, status, description, created_at
         FROM wallet_transactions WHERE user_id = ? ORDER BY created_at DESC`,
          [userId],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT id, seat_id, issue_description, status, created_at
         FROM maintenance_requests WHERE user_id = ? ORDER BY created_at DESC`,
          [userId],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT id, title, content, created_at
         FROM notices WHERE target_user_id = ? ORDER BY created_at DESC`,
          [userId],
        ),
      ]);

    if (!userRows.length) {
      res.status(404).json({ error: "User not found." });
      return;
    }

    res.status(200).json({
      exported_at: new Date().toISOString(),
      profile: userRows[0],
      bookings,
      wallet_transactions: wallet,
      maintenance_requests: maintenance,
      notices,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PR2: DELETE /api/me — Anonymizes PII while preserving financial ledger rows.
 * Blocks erasure while a pending_payout exists (confirmed in /grill-me).
 */
export const deleteMyAccount = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const userId = req.user!.id;

    const result = await withTransaction(async (conn) => {
      const [[user]] = await conn.query<RowDataPacket[]>(
        "SELECT id, deleted_at, anonymized_at FROM users WHERE id = ? FOR UPDATE",
        [userId],
      );
      if (!user) {
        return { status: 404 as const, body: { error: "User not found." } };
      }

      const [pendingPayouts] = await conn.query<RowDataPacket[]>(
        "SELECT id FROM wallet_transactions WHERE user_id = ? AND status = 'pending_payout' LIMIT 1",
        [userId],
      );
      if (pendingPayouts.length > 0) {
        return {
          status: 409 as const,
          body: {
            error:
              "Cannot erase account while a payout request is pending. Please wait for it to be settled.",
          },
        };
      }

      const anonymizedEmail = `deleted-${userId}-${crypto.randomBytes(4).toString("hex")}@anonymized.local`;
      const unusableHash = `ERASED_${crypto.randomBytes(32).toString("hex")}`;

      await conn.query(
        `UPDATE users
         SET name = 'Deleted User',
             email = ?,
             password_hash = ?,
             status = 'inactive',
             token_version = token_version + 1,
             deleted_at = COALESCE(deleted_at, NOW()),
             anonymized_at = NOW(),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [anonymizedEmail, unusableHash, userId],
      );

      await conn.query("DELETE FROM password_resets WHERE user_id = ?", [
        userId,
      ]);

      await recordAuditLog(conn, {
        actorId: userId,
        action: "user.self_erase",
        targetType: "user",
        targetId: userId,
        metadata: { preserved_financial_ledger: true },
      });

      return {
        status: 200 as const,
        body: {
          message:
            "Your personal data has been anonymized and your session closed.",
        },
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
};
