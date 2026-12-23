// backend/src/controllers/walletController.ts
import { Request, Response, NextFunction } from "express";
import pool from "../db";
import { RowDataPacket, ResultSetHeader } from "mysql2/promise";
import { withTransaction } from "../utils/withTransaction";
import { recordAuditLog } from "../services/auditService";

// Full wallet ledger for the signed-in student.
export const getMyWallet = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user!.id;
    const [[userRows], [transactions]] = await Promise.all([
      pool.query<RowDataPacket[]>(
        "SELECT credit_balance FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1",
        [userId],
      ),
      pool.query<RowDataPacket[]>(
        `SELECT id, amount, type, status, description, created_at
         FROM wallet_transactions WHERE user_id = ? ORDER BY created_at DESC, id DESC`,
        [userId],
      ),
    ]);

    if (!userRows.length) {
      res.status(404).json({ error: "User not found." });
      return;
    }
    res.json({ credit_balance: userRows[0].credit_balance, transactions });
  } catch (err) {
    next(err);
  }
};

// Get current user's wallet balance (credit_balance field)
export const getBalance = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user!.id;
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT credit_balance FROM users WHERE id = ? AND deleted_at IS NULL",
      [userId],
    );
    if (!rows.length) return res.status(404).json({ error: "User not found." });
    res.json({ credit_balance: (rows[0] as any).credit_balance });
  } catch (err) {
    next(err);
  }
};

// Request a payout (redeem credits)
// S1 & D5: Lock user row INSIDE transaction and release exactly once via withTransaction.
export const redeem = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user!.id;
    const rawAmount = Number(req.body?.amount);
    if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
      res.status(422).json({ error: "Valid positive amount is required." });
      return;
    }
    const amt = Math.round(rawAmount * 100) / 100;
    if (amt <= 0) {
      res.status(422).json({ error: "Valid positive amount is required." });
      return;
    }

    const result = await withTransaction(async (conn) => {
      const [balRows] = await conn.query<RowDataPacket[]>(
        "SELECT credit_balance FROM users WHERE id = ? AND deleted_at IS NULL FOR UPDATE",
        [userId],
      );
      if (!balRows.length) {
        return { status: 404 as const, body: { error: "User not found." } };
      }
      const balance = Number(balRows[0].credit_balance);
      if (amt > balance) {
        return {
          status: 400 as const,
          body: { error: "Insufficient credit balance." },
        };
      }

      // Atomic conditional update as defense-in-depth alongside FOR UPDATE + CHECK constraint
      const [deductRes] = await conn.query<ResultSetHeader>(
        "UPDATE users SET credit_balance = credit_balance - ? WHERE id = ? AND credit_balance >= ?",
        [amt, userId, amt],
      );
      if (deductRes.affectedRows === 0) {
        return {
          status: 400 as const,
          body: { error: "Insufficient credit balance." },
        };
      }

      const [txRes] = await conn.query<ResultSetHeader>(
        `INSERT INTO wallet_transactions (user_id, amount, type, status, description)
         VALUES (?, ?, 'refund_payout', 'pending_payout', ?)`,
        [userId, amt, `Payout request of ${amt.toFixed(2)}`],
      );
      return {
        status: 201 as const,
        body: { message: "Payout requested.", transaction_id: txRes.insertId },
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
};

// List user's payout transactions
export const listPayouts = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user!.id;
    const isStaff = req.user!.role === "manager" || req.user!.role === "admin";
    const [rows] = await pool.query<RowDataPacket[]>(
      isStaff
        ? `SELECT wt.id, wt.user_id, u.name AS user_name, u.email AS user_email,
                  wt.amount, wt.status, wt.description, wt.created_at
           FROM wallet_transactions wt JOIN users u ON u.id = wt.user_id
           WHERE wt.type = 'refund_payout' AND wt.status = 'pending_payout'
           ORDER BY wt.created_at ASC, wt.id ASC`
        : `SELECT id, amount, status, description, created_at
           FROM wallet_transactions
           WHERE user_id = ? AND type = 'refund_payout'
           ORDER BY created_at DESC, id DESC`,
      isStaff ? [] : [userId],
    );
    res.json({ payouts: rows });
  } catch (err) {
    next(err);
  }
};

// Admin/Manager can update payout status (mark completed or rejected).
// S3 & D1: Separation of duties (cannot self-approve or approve payouts for closures you created)
// and writes processed_by + updated_at inside withTransaction.
export const updatePayoutStatus = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const actorId = req.user!.id;
    const actorRole = req.user!.role;
    const allowed = ["completed", "rejected"];
    if (!allowed.includes(status)) {
      res.status(400).json({ error: "Invalid status." });
      return;
    }

    const result = await withTransaction(async (conn) => {
      const [txRows] = await conn.query<RowDataPacket[]>(
        "SELECT user_id, amount, status FROM wallet_transactions WHERE id = ? FOR UPDATE",
        [id],
      );
      if (!txRows.length) {
        return {
          status: 404 as const,
          body: { error: "Transaction not found." },
        };
      }
      const tx = txRows[0];
      if (tx.status !== "pending_payout") {
        return {
          status: 400 as const,
          body: { error: "Only pending payouts can be updated." },
        };
      }

      // Nobody may approve/reject their own payout request
      if (Number(tx.user_id) === actorId) {
        return {
          status: 403 as const,
          body: {
            error: "You cannot approve or reject your own payout request.",
          },
        };
      }

      // Separation of duties (S3): a manager who created a closure that credited this user
      // cannot approve/reject that user's payout; a different manager or admin must act.
      if (actorRole !== "admin") {
        const [closureConflict] = await conn.query<RowDataPacket[]>(
          `SELECT wt.id
           FROM wallet_transactions wt
           JOIN library_closures lc ON lc.id = wt.source_closure_id
           WHERE wt.user_id = ?
             AND wt.type = 'closure_credit'
             AND lc.created_by = ?
           LIMIT 1`,
          [tx.user_id, actorId],
        );
        if (closureConflict.length > 0) {
          return {
            status: 403 as const,
            body: {
              error:
                "Separation of duties: a different manager or admin must process this payout.",
            },
          };
        }
      }

      if (status === "rejected") {
        await conn.query(
          "UPDATE users SET credit_balance = credit_balance + ? WHERE id = ?",
          [tx.amount, tx.user_id],
        );
      }

      await conn.query(
        "UPDATE wallet_transactions SET status = ?, processed_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        [status, actorId, id],
      );

      await recordAuditLog(conn, {
        actorId,
        action: `payout.${status}`,
        targetType: "wallet_transaction",
        targetId: String(id),
        metadata: { user_id: tx.user_id, amount: Number(tx.amount) },
      });

      return { status: 200 as const, body: { message: `Payout ${status}.` } };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
};
