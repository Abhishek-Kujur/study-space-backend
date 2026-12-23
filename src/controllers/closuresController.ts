import { Request, Response, NextFunction } from "express";
import pool from "../db";
import { RowDataPacket, ResultSetHeader } from "mysql2/promise";
import { expandDateRange, isValidDate, todayIST } from "../utils/dateHelpers";
import { withTransaction } from "../utils/withTransaction";
import { recordAuditLog } from "../services/auditService";

const ACTIVE_DAYS_BY_DURATION: Record<string, number> = {
  daily: 1,
  weekly: 7,
  monthly: 30,
};

/**
 * Computes the per-day closure credit from the affected subscription's own
 * pricing plan (never over-paying half-day or monthly subscribers at the daily rate).
 */
export function computeClosureCreditAmount(
  planPrice: number | string,
  durationType: string,
): number {
  const activeDays = ACTIVE_DAYS_BY_DURATION[durationType] ?? 1;
  const price = Number(planPrice);
  if (!Number.isFinite(price) || price <= 0) return 0;
  return Math.round((price / activeDays) * 100) / 100;
}

export const listClosures = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT id, DATE_FORMAT(closure_date, '%Y-%m-%d') AS closure_date, reason, created_by, created_at FROM library_closures ORDER BY library_closures.closure_date DESC",
    );
    res.json({ closures: rows });
  } catch (err) {
    next(err);
  }
};

export const createClosure = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { closure_date, start_date, end_date, reason } = req.body;
    const startDate = start_date ?? closure_date;
    const endDate = end_date ?? closure_date ?? start_date;

    if (!isValidDate(startDate) || !isValidDate(endDate)) {
      res.status(422).json({
        error: "Provide a valid closure_date or valid start_date and end_date.",
      });
      return;
    }
    if (typeof reason !== "string" || reason.trim().length < 2) {
      res.status(422).json({ error: "reason must be at least 2 characters." });
      return;
    }

    // S2: Reject back-dated closures
    if (startDate < todayIST()) {
      res.status(422).json({ error: "Closure dates cannot be in the past." });
      return;
    }

    let closureDates: string[];
    try {
      closureDates = expandDateRange(startDate, endDate);
    } catch (err: any) {
      res.status(422).json({ error: err.message });
      return;
    }

    const result = await withTransaction(async (conn) => {
      const [existing] = await conn.query<RowDataPacket[]>(
        "SELECT DATE_FORMAT(closure_date, '%Y-%m-%d') AS closure_date FROM library_closures WHERE closure_date IN (?) FOR UPDATE",
        [closureDates],
      );
      const existingDates = new Set(
        existing.map((row) => String(row.closure_date).slice(0, 10)),
      );
      const newDates = closureDates.filter((date) => !existingDates.has(date));

      if (newDates.length === 0) {
        return {
          status: 200 as const,
          body: {
            message: "All dates in this range are already marked as closed.",
            closure_ids: [],
            closures_created: 0,
            allocations_removed: 0,
          },
        };
      }

      const createdBy = req.user!.id;
      const closureValues = newDates.map(() => "(?, ?, ?)").join(", ");
      const closureParams = newDates.flatMap((date) => [
        date,
        reason.trim(),
        createdBy,
      ]);
      await conn.query<ResultSetHeader>(
        `INSERT INTO library_closures (closure_date, reason, created_by) VALUES ${closureValues}`,
        closureParams,
      );

      const [closureRows] = await conn.query<RowDataPacket[]>(
        "SELECT id, DATE_FORMAT(closure_date, '%Y-%m-%d') AS closure_date FROM library_closures WHERE closure_date IN (?)",
        [newDates],
      );
      const closureIdByDate = new Map<string, number>();
      const closureIds: number[] = [];
      for (const row of closureRows) {
        closureIdByDate.set(
          String(row.closure_date).slice(0, 10),
          Number(row.id),
        );
        closureIds.push(Number(row.id));
      }

      // Join pricing_plans so each affected student is credited at their actual plan's daily rate
      const [allocRows] = await conn.query<RowDataPacket[]>(
        `SELECT sa.id AS allocation_id,
                DATE_FORMAT(sa.allocation_date, '%Y-%m-%d') AS allocation_date,
                sub.id AS subscription_id,
                sub.user_id,
                sa.seat_id,
                sa.shift,
                pp.price AS plan_price,
                pp.duration_type
         FROM seat_allocations sa
         JOIN subscriptions sub ON sa.subscription_id = sub.id
         JOIN pricing_plans pp ON sub.pricing_plan_id = pp.id
         WHERE sa.allocation_date IN (?)
         FOR UPDATE`,
        [newDates],
      );

      for (const row of allocRows) {
        const creditAmount = computeClosureCreditAmount(
          row.plan_price,
          String(row.duration_type),
        );
        const sourceClosureId =
          closureIdByDate.get(String(row.allocation_date).slice(0, 10)) ?? null;
        if (creditAmount > 0) {
          await conn.query(
            "UPDATE users SET credit_balance = credit_balance + ? WHERE id = ?",
            [creditAmount, row.user_id],
          );
          await conn.query(
            `INSERT INTO wallet_transactions (user_id, amount, type, status, description, source_closure_id)
             VALUES (?, ?, 'closure_credit', 'completed', ?, ?)`,
            [
              row.user_id,
              creditAmount,
              `Credit for library closure on ${row.allocation_date} (${row.shift} shift)`,
              sourceClosureId,
            ],
          );
        }
      }

      if (allocRows.length) {
        const allocIds = allocRows.map((row) => row.allocation_id);
        await conn.query("DELETE FROM seat_allocations WHERE id IN (?)", [
          allocIds,
        ]);

        // Keep normalized seat_slot_allocations in sync
        for (const row of allocRows) {
          await conn.query(
            "DELETE FROM seat_slot_allocations WHERE subscription_id = ? AND allocation_date = ?",
            [row.subscription_id, row.allocation_date],
          );
        }
      }

      await recordAuditLog(conn, {
        actorId: createdBy,
        action: "closure.create",
        targetType: "library_closure",
        targetId: closureIds.join(","),
        metadata: {
          dates: newDates,
          reason: reason.trim(),
          allocations_removed: allocRows.length,
        },
      });

      return {
        status: 201 as const,
        body: {
          message: "Closure dates created and affected users credited.",
          closure_id: closureIds.length === 1 ? closureIds[0] : undefined,
          closure_ids: closureIds,
          closures_created: closureIds.length,
          allocations_removed: allocRows.length,
        },
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
};
