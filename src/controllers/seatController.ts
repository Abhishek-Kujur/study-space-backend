import { Request, Response, NextFunction } from "express";
import { PoolConnection, RowDataPacket } from "mysql2/promise";
import { isValidDate, todayIST } from "../utils/dateHelpers";
import {
  calculateBookingSchedule,
  isDuration,
  type Duration,
} from "../utils/bookingSchedule";
import pool from "../db";

const VALID_SHIFTS = ["full", "first_half", "second_half"] as const;
type Shift = (typeof VALID_SHIFTS)[number];

function conflictingShifts(shift: Shift): string[] {
  switch (shift) {
    case "full":
      return ["full", "first_half", "second_half"];
    case "first_half":
      return ["full", "first_half"];
    case "second_half":
      return ["full", "second_half"];
  }
}

// ─────────────────────────────────────────────────────────────
// GET /api/seats/availability
// ─────────────────────────────────────────────────────────────
export const getAvailableSeats = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { start_date, end_date, shift, pricing_plan_id, duration_type } =
      req.query;
    const hasTier =
      pricing_plan_id !== undefined || duration_type !== undefined;
    if (
      !isValidDate(start_date) ||
      (shift !== undefined && !VALID_SHIFTS.includes(shift as Shift)) ||
      (pricing_plan_id === undefined && shift === undefined)
    ) {
      res.status(422).json({
        error: "Provide a valid start_date and a shift or pricing_plan_id.",
      });
      return;
    }
    if (duration_type !== undefined && !isDuration(duration_type)) {
      res
        .status(422)
        .json({ error: "duration_type must be daily, weekly, or monthly." });
      return;
    }

    let duration: Duration | undefined = duration_type;
    let shiftVal = shift as Shift;
    if (pricing_plan_id !== undefined) {
      const id = Number(pricing_plan_id);
      if (
        typeof pricing_plan_id !== "string" ||
        !/^\d+$/.test(pricing_plan_id) ||
        !Number.isSafeInteger(id) ||
        id < 1
      ) {
        res
          .status(422)
          .json({ error: "pricing_plan_id must be a positive integer." });
        return;
      }
      const [[plan]] = await pool.query<
        (RowDataPacket & { duration_type: Duration; shift_type: Shift })[]
      >(
        "SELECT duration_type, shift_type FROM pricing_plans WHERE id = ? AND is_active = TRUE",
        [id],
      );
      if (!plan) {
        res.status(404).json({ error: "Pricing plan not found or inactive." });
        return;
      }
      if (
        (duration && duration !== plan.duration_type) ||
        (shift && shift !== plan.shift_type)
      ) {
        res.status(422).json({
          error:
            "The requested duration or shift does not match the pricing plan.",
        });
        return;
      }
      duration = plan.duration_type;
      shiftVal = plan.shift_type;
    }
    if (duration === "daily" && shiftVal !== "full") {
      res.status(422).json({ error: "Daily passes are Full Day only." });
      return;
    }

    const schedule = duration
      ? await calculateBookingSchedule(pool, start_date, duration)
      : undefined;
    if (schedule === null) {
      res.status(409).json({
        error: "The library is closed on the selected start date.",
        closure_dates: [start_date],
      });
      return;
    }
    // Existing subscription moves still query their explicit remaining date range.
    const endStr = schedule?.endDate ?? end_date;
    if (!isValidDate(endStr) || endStr < start_date) {
      res.status(422).json({
        error:
          "end_date must be a valid date on or after start_date when no tier is supplied.",
      });
      return;
    }
    const blockedShifts = conflictingShifts(shiftVal);

    const [seats] = await pool.query<any[]>(
      `SELECT
         s.id,
         s.seat_identifier,
         s.is_operational
       FROM seats s
       WHERE s.is_operational = TRUE
         AND NOT EXISTS (
           SELECT 1
           FROM seat_allocations sa
           WHERE sa.seat_id        = s.id
             AND sa.allocation_date ${hasTier ? "IN (?)" : "BETWEEN ? AND ?"}
             AND sa.shift          IN (?)
         )
       ORDER BY CAST(SUBSTRING(s.seat_identifier, 2) AS UNSIGNED) ASC`,
      schedule
        ? [schedule.allocationDates, blockedShifts]
        : [start_date, endStr, blockedShifts],
    );

    res.status(200).json({
      query: {
        start_date,
        end_date: endStr,
        shift: shiftVal,
        ...(schedule && {
          active_days: schedule.activeDays,
          closed_days_skipped: schedule.closedDaysSkipped,
          allocation_dates: schedule.allocationDates,
        }),
      },
      available_count: seats.length,
      seats,
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// GET /api/seats — list all seats
// ─────────────────────────────────────────────────────────────
export const listAllSeats = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const rawDate =
      typeof req.query.date === "string" ? req.query.date.trim() : "";
    const shift = typeof req.query.shift === "string" ? req.query.shift : "all";
    if (rawDate && !isValidDate(rawDate)) {
      res.status(422).json({ error: "date must be a valid YYYY-MM-DD date." });
      return;
    }
    const targetDate = rawDate || todayIST();
    if (!["all", ...VALID_SHIFTS].includes(shift)) {
      res.status(422).json({
        error: "shift must be all, full, first_half, or second_half.",
      });
      return;
    }

    const isStaff = req.user?.role === "manager" || req.user?.role === "admin";

    // S4: Only join and return student PII (user_id, user_name, user_email) for manager/admin.
    const [rows] = await pool.query<RowDataPacket[]>(
      isStaff
        ? `SELECT s.id, s.seat_identifier, s.seat_identifier AS seat_number,
                  s.is_operational, sa.id AS allocation_id, sa.shift,
                  u.id AS user_id, u.name AS user_name, u.email AS user_email,
                  sub.start_date, sub.end_date
           FROM seats s
           LEFT JOIN seat_allocations sa
             ON sa.seat_id = s.id
            AND sa.allocation_date = ?
            AND (? = 'all' OR sa.shift = ?)
           LEFT JOIN subscriptions sub ON sub.id = sa.subscription_id
           LEFT JOIN users u ON u.id = sub.user_id
           ORDER BY CAST(SUBSTRING(s.seat_identifier, 2) AS UNSIGNED) ASC, sa.shift ASC`
        : `SELECT s.id, s.seat_identifier, s.seat_identifier AS seat_number,
                  s.is_operational, sa.id AS allocation_id, sa.shift,
                  sub.start_date, sub.end_date
           FROM seats s
           LEFT JOIN seat_allocations sa
             ON sa.seat_id = s.id
            AND sa.allocation_date = ?
            AND (? = 'all' OR sa.shift = ?)
           LEFT JOIN subscriptions sub ON sub.id = sa.subscription_id
           ORDER BY CAST(SUBSTRING(s.seat_identifier, 2) AS UNSIGNED) ASC, sa.shift ASC`,
      [targetDate, shift, shift],
    );
    const byId = new Map<
      number,
      {
        id: number;
        seat_identifier: string;
        seat_number: string;
        is_operational: number | boolean;
        allocations: Array<Record<string, unknown>>;
      }
    >();
    for (const row of rows) {
      let seat = byId.get(row.id);
      if (!seat) {
        seat = {
          id: row.id,
          seat_identifier: row.seat_identifier,
          seat_number: row.seat_number,
          is_operational: row.is_operational,
          allocations: [],
        };
        byId.set(row.id, seat);
      }
      if (row.allocation_id !== null) {
        seat.allocations.push(
          isStaff
            ? {
                id: row.allocation_id,
                user_id: row.user_id,
                user_name: row.user_name,
                user_email: row.user_email,
                shift: row.shift,
                start_date: row.start_date,
                end_date: row.end_date,
              }
            : {
                id: row.allocation_id,
                shift: row.shift,
                start_date: row.start_date,
                end_date: row.end_date,
              },
        );
      }
    }
    const seats = [...byId.values()];
    res.json({ seats });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// PATCH /api/seats/:id/operational  — Manager/Admin
// Toggle is_operational
// ─────────────────────────────────────────────────────────────
export const toggleOperational = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { id } = req.params;
    const { is_operational } = req.body;

    if (typeof is_operational !== "boolean") {
      res.status(422).json({ error: "is_operational (boolean) is required." });
      return;
    }

    const [result] = await pool.query<any>(
      "UPDATE seats SET is_operational = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      [is_operational ? 1 : 0, id],
    );

    if (result.affectedRows === 0) {
      res.status(404).json({ error: "Seat not found." });
      return;
    }

    res.json({
      message: `Seat is now ${is_operational ? "operational" : "non-operational"}.`,
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /api/seats/capacity  — Admin only
// Dynamically scales sequential cubicles C1..CN (1..500)
// ─────────────────────────────────────────────────────────────
export const updateSeatCapacity = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  let conn: PoolConnection | undefined;
  let transactionOpen = false;

  try {
    const targetCount = req.body?.target_count;
    if (
      !Number.isInteger(targetCount) ||
      targetCount < 1 ||
      targetCount > 500
    ) {
      res
        .status(422)
        .json({ error: "target_count must be an integer between 1 and 500." });
      return;
    }

    conn = await pool.getConnection();
    await conn.beginTransaction();
    transactionOpen = true;

    const [existingSeats] = await conn.query<
      (RowDataPacket & {
        id: number;
        seat_identifier: string;
        seat_num: number;
      })[]
    >(
      `SELECT id, seat_identifier, CAST(SUBSTRING(seat_identifier, 2) AS UNSIGNED) AS seat_num
       FROM seats
       ORDER BY seat_num ASC
       FOR UPDATE`,
    );

    const previousCount = existingSeats.length;
    let added = 0;
    let removed = 0;
    let warning: string | null = null;

    if (targetCount > previousCount) {
      const startNum =
        existingSeats.length > 0
          ? Math.max(
              previousCount,
              existingSeats[existingSeats.length - 1].seat_num,
            ) + 1
          : 1;
      const toInsert: Array<[string, boolean]> = [];
      for (
        let num = startNum;
        toInsert.length < targetCount - previousCount;
        num++
      ) {
        toInsert.push([`C${num}`, true]);
      }
      if (toInsert.length > 0) {
        await conn.query(
          "INSERT INTO seats (seat_identifier, is_operational) VALUES ?",
          [toInsert],
        );
        added = toInsert.length;
      }
    } else if (targetCount < previousCount) {
      for (let i = existingSeats.length - 1; i >= 0; i--) {
        const seat = existingSeats[i];
        if (seat.seat_num <= targetCount) {
          break;
        }

        const [allocRows] = await conn.query<RowDataPacket[]>(
          "SELECT 1 FROM seat_allocations WHERE seat_id = ? LIMIT 1",
          [seat.id],
        );
        const [subRows] = await conn.query<RowDataPacket[]>(
          "SELECT 1 FROM subscriptions WHERE seat_id = ? LIMIT 1",
          [seat.id],
        );
        if (allocRows.length > 0 || subRows.length > 0) {
          warning = `Cannot remove ${seat.seat_identifier} because historical or active bookings exist. Capacity reduction stopped at ${previousCount - removed} cubicles.`;
          break;
        }

        const [maintRows] = await conn.query<RowDataPacket[]>(
          "SELECT 1 FROM maintenance_requests WHERE seat_id = ? LIMIT 1",
          [seat.id],
        );
        if (maintRows.length > 0) {
          warning = `Cannot remove ${seat.seat_identifier} because maintenance history exists. Capacity reduction stopped at ${previousCount - removed} cubicles.`;
          break;
        }

        await conn.query("DELETE FROM seats WHERE id = ?", [seat.id]);
        removed += 1;
      }
    }

    await conn.commit();
    transactionOpen = false;

    const currentCount = previousCount + added - removed;
    res.status(200).json({
      previous_count: previousCount,
      current_count: currentCount,
      added,
      removed,
      warning,
    });
  } catch (err) {
    next(err);
  } finally {
    try {
      if (transactionOpen) await conn?.rollback();
    } finally {
      conn?.release();
    }
  }
};
