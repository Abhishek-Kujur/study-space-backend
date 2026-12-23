import type {
  PoolConnection,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise";
import pool from "../db";
import { AppError } from "../utils/AppError";
import { withTransaction } from "../utils/withTransaction";
import { isValidDate, todayIST } from "../utils/dateHelpers";
import {
  calculateBookingSchedule,
  type Duration,
} from "../utils/bookingSchedule";
import {
  VALID_SHIFTS,
  conflictingShifts,
  findStudentConflict,
  type Shift,
  type StudentAllocation,
} from "./shiftService";
import { insertSeatAllocations } from "./seatAllocationService";
import {
  deductWalletCreditForBooking,
  lockUserWalletBalance,
} from "./walletService";
import { PENDING_HOLD_MINUTES } from "./paymentService";

export interface CreateBookingInput {
  seat_id: unknown;
  pricing_plan_id: unknown;
  start_date: unknown;
  shift: unknown;
  use_wallet_credit?: unknown;
  payment_method?: unknown;
}

export interface ListBookingsQuery {
  payment_status?: unknown;
  shift?: unknown;
  seat_id?: unknown;
  user_id?: unknown;
  search?: unknown;
  page?: unknown;
  limit?: unknown;
}

interface MoveSeatResult {
  subscription_id: number;
  old_seat_id: number;
  new_seat_id: number;
  new_seat_identifier: string;
  allocations_moved: number;
}

const CONCURRENCY_ERROR_CODES = new Set([
  "ER_LOCK_DEADLOCK",
  "ER_LOCK_WAIT_TIMEOUT",
  "ER_DUP_ENTRY",
]);

/**
 * Reusable booking domain service encapsulating transaction boundaries,
 * row locking, concurrency error mapping, and seat-move logic (A1, A5).
 */
export class BookingService {
  /** Maps transient InnoDB lock/duplicate errors to a clean 409 Conflict AppError. */
  mapConcurrencyError(err: unknown): AppError | null {
    const code = (err as { code?: string } | null)?.code;
    if (code && CONCURRENCY_ERROR_CODES.has(code)) {
      return new AppError(
        409,
        "Seat conflict detected due to concurrent booking. Please try again.",
      );
    }
    return null;
  }

  async createBooking(userId: number, input: CreateBookingInput) {
    const { seat_id, pricing_plan_id, start_date, shift, use_wallet_credit } =
      input;
    if (
      !Number.isSafeInteger(seat_id) ||
      (seat_id as number) < 1 ||
      !Number.isSafeInteger(pricing_plan_id) ||
      (pricing_plan_id as number) < 1 ||
      !isValidDate(start_date) ||
      !VALID_SHIFTS.includes(shift as Shift)
    ) {
      throw new AppError(
        422,
        "Provide a valid seat_id, pricing_plan_id, start_date, and shift.",
      );
    }
    const today = todayIST();
    if ((start_date as string) < today) {
      throw new AppError(422, "start_date cannot be in the past.");
    }

    const seatId = seat_id as number;
    const planId = pricing_plan_id as number;
    const startDate = start_date as string;
    const shiftVal = shift as Shift;

    try {
      return await withTransaction(async (conn) => {
        const [[plan]] = await conn.query<
          (RowDataPacket & {
            name: string;
            duration_type: Duration;
            shift_type: Shift;
            price: string;
          })[]
        >(
          `SELECT name, duration_type, shift_type, price FROM pricing_plans
           WHERE id = ? AND is_active = TRUE LOCK IN SHARE MODE`,
          [planId],
        );
        if (!plan) {
          throw new AppError(404, "Pricing plan not found or inactive.");
        }
        if (plan.shift_type !== shiftVal) {
          throw new AppError(
            422,
            "The requested shift does not match the selected pricing plan.",
          );
        }

        const schedule = await calculateBookingSchedule(
          conn,
          startDate,
          plan.duration_type,
          true,
        );
        if (!schedule) {
          throw new AppError(
            409,
            "The library is closed on the selected start date.",
            {
              error: "The library is closed on the selected start date.",
              closure_dates: [startDate],
            },
          );
        }
        const { allocationDates, endDate, closedDaysSkipped } = schedule;

        // Serialize bookings for this student even when they have no allocations yet.
        const creditBalance = await lockUserWalletBalance(conn, userId);
        if (creditBalance === null) {
          throw new AppError(401, "User account no longer exists.");
        }

        // S5: Max 1 active pending booking hold per student
        const [pendingHolds] = await conn.query<RowDataPacket[]>(
          `SELECT id FROM subscriptions
           WHERE user_id = ? AND payment_status = 'pending' AND hold_expires_at > NOW()
           LIMIT 1 FOR UPDATE`,
          [userId],
        );
        if (pendingHolds.length > 0) {
          const msg =
            "You already have a pending booking awaiting payment. Complete or wait for it to expire before booking another seat.";
          throw new AppError(409, msg, {
            error: msg,
            pending_subscription_id: pendingHolds[0].id,
          });
        }

        const [studentAllocations] = await conn.query<
          (RowDataPacket & StudentAllocation)[]
        >(
          `SELECT DATE_FORMAT(sa.allocation_date, '%Y-%m-%d') AS allocation_date,
                  sa.shift, sub.id AS subscription_id, st.seat_identifier,
                  DATE_FORMAT(sub.start_date, '%Y-%m-%d') AS start_date,
                  DATE_FORMAT(sub.end_date, '%Y-%m-%d') AS end_date
           FROM subscriptions sub
           JOIN seat_allocations sa ON sa.subscription_id = sub.id
           JOIN seats st ON st.id = sa.seat_id
           WHERE sub.user_id = ? AND sub.payment_status = 'completed' AND sa.allocation_date IN (?)
           FOR UPDATE`,
          [userId, allocationDates],
        );
        const studentConflict = findStudentConflict(
          allocationDates,
          studentAllocations,
          shiftVal,
          plan.duration_type,
        );
        if (studentConflict) {
          throw new AppError(
            409,
            "You already have an overlapping booking.",
            studentConflict as unknown as Record<string, unknown>,
          );
        }

        const [[seat]] = await conn.query<RowDataPacket[]>(
          "SELECT seat_identifier, is_operational FROM seats WHERE id = ? FOR UPDATE",
          [seatId],
        );
        if (!seat) {
          throw new AppError(404, "Seat not found.");
        }
        if (!seat.is_operational) {
          throw new AppError(409, "This seat is not currently operational.");
        }

        const [conflicts] = await conn.query<RowDataPacket[]>(
          `SELECT allocation_date, shift FROM seat_allocations
           WHERE seat_id = ? AND allocation_date IN (?) AND shift IN (?)
           LIMIT 1 FOR UPDATE`,
          [seatId, allocationDates, conflictingShifts(plan.shift_type)],
        );
        if (conflicts.length) {
          const msg =
            "Seat is not available for the requested dates and shift.";
          throw new AppError(409, msg, {
            error: msg,
            conflict: {
              allocation_date: conflicts[0].allocation_date,
              existing_shift: conflicts[0].shift,
              requested_shift: shiftVal,
            },
          });
        }

        // Optional wallet deduction (decoupled via walletService A6)
        let discount = 0;
        let amountPaid = Number(plan.price);
        if (use_wallet_credit === true) {
          discount =
            Math.round(Math.min(Number(plan.price), creditBalance) * 100) / 100;
          if (discount > 0) {
            amountPaid =
              Math.round((Number(plan.price) - discount) * 100) / 100;
            const deducted = await deductWalletCreditForBooking(
              conn,
              userId,
              discount,
            );
            if (!deducted) {
              throw new AppError(409, "Insufficient wallet credit balance.");
            }
          }
        }

        // S5: Fully wallet-covered bookings complete immediately; otherwise hold for 20 min.
        const requestedMethod =
          input.payment_method === "razorpay" ? "razorpay" : "pay_at_desk";
        const isFullyPaidByWallet = amountPaid <= 0;
        const paymentStatus: "pending" | "completed" = isFullyPaidByWallet
          ? "completed"
          : "pending";
        const paymentMethod = isFullyPaidByWallet ? "wallet" : requestedMethod;

        const [subResult] = await conn.query<ResultSetHeader>(
          `INSERT INTO subscriptions
             (user_id, seat_id, pricing_plan_id, start_date, end_date, shift, payment_status, payment_method, amount_paid, wallet_discount, hold_expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${isFullyPaidByWallet ? "NULL" : `DATE_ADD(NOW(), INTERVAL ${PENDING_HOLD_MINUTES} MINUTE)`})`,
          [
            userId,
            seatId,
            planId,
            startDate,
            endDate,
            shiftVal,
            paymentStatus,
            paymentMethod,
            amountPaid,
            discount,
          ],
        );
        const subscriptionId = subResult.insertId;

        await insertSeatAllocations(
          conn,
          seatId,
          subscriptionId,
          allocationDates,
          shiftVal,
        );

        if (paymentStatus === "completed" && allocationDates.includes(today)) {
          await conn.query(
            `UPDATE users SET status = 'active' WHERE id = ? AND status != 'blacklisted'`,
            [userId],
          );
        }

        return {
          message:
            paymentStatus === "completed"
              ? "Booking created successfully."
              : `Seat held for ${PENDING_HOLD_MINUTES} minutes. Complete payment to confirm.`,
          subscription: {
            id: subscriptionId,
            user_id: userId,
            seat_id: seatId,
            pricing_plan_id: planId,
            seat_identifier: seat.seat_identifier,
            plan_name: plan.name,
            price: plan.price,
            wallet_discount: discount,
            amount_paid: amountPaid,
            start_date: startDate,
            end_date: endDate,
            shift: shiftVal,
            payment_status: paymentStatus,
            payment_method: paymentMethod,
            hold_minutes: isFullyPaidByWallet ? 0 : PENDING_HOLD_MINUTES,
            days_booked: allocationDates.length,
            closed_days_skipped: closedDaysSkipped,
          },
        };
      });
    } catch (err) {
      const mapped = this.mapConcurrencyError(err);
      if (mapped) throw mapped;
      throw err;
    }
  }

  async getMyBookings(userId: number) {
    const [rows] = await pool.query<
      (RowDataPacket & { id: number; allocation_date: string | null })[]
    >(
      `SELECT
         sub.id,
         DATE_FORMAT(sub.start_date, '%Y-%m-%d') AS start_date,
         DATE_FORMAT(sub.end_date, '%Y-%m-%d') AS end_date,
         sub.shift,
         sub.payment_status,
         sub.amount_paid,
         sub.created_at,
         s.id              AS seat_id,
         s.seat_identifier,
         pp.id             AS pricing_plan_id,
         pp.name           AS plan_name,
         pp.duration_type,
         pp.shift_type,
         pp.price,
         DATE_FORMAT(sa.allocation_date, '%Y-%m-%d') AS allocation_date
       FROM subscriptions sub
       JOIN seats         s  ON s.id  = sub.seat_id
       JOIN pricing_plans pp ON pp.id = sub.pricing_plan_id
       LEFT JOIN seat_allocations sa ON sa.subscription_id = sub.id
         AND sa.allocation_date >= ?
         AND sub.payment_status = 'completed'
       WHERE sub.user_id = ?
       ORDER BY sub.created_at DESC, sub.id DESC, sa.allocation_date`,
      [todayIST(), userId],
    );

    const bookingsById = new Map<
      number,
      { allocation_dates: string[]; [key: string]: unknown }
    >();
    for (const { allocation_date, ...subscription } of rows) {
      let booking = bookingsById.get(subscription.id);
      if (!booking) {
        booking = { ...subscription, allocation_dates: [] };
        bookingsById.set(subscription.id, booking);
      }
      if (allocation_date) booking.allocation_dates.push(allocation_date);
    }
    const bookings = [...bookingsById.values()];
    return { count: bookings.length, bookings };
  }

  async getAllBookings(query: ListBookingsQuery) {
    const { payment_status, shift, seat_id, user_id, search, page, limit } =
      query;
    const filters: string[] = [];
    const params: unknown[] = [];

    if (
      payment_status &&
      ["pending", "completed"].includes(payment_status as string)
    ) {
      filters.push("sub.payment_status = ?");
      params.push(payment_status);
    }
    if (
      shift &&
      ["full", "first_half", "second_half"].includes(shift as string)
    ) {
      filters.push("sub.shift = ?");
      params.push(shift);
    }
    if (seat_id && !isNaN(Number(seat_id))) {
      filters.push("sub.seat_id = ?");
      params.push(Number(seat_id));
    }
    if (user_id && !isNaN(Number(user_id))) {
      filters.push("sub.user_id = ?");
      params.push(Number(user_id));
    }

    const searchTerm = typeof search === "string" ? search.trim() : "";
    if (searchTerm) {
      filters.push(
        "(u.name LIKE ? OR u.email LIKE ? OR s.seat_identifier LIKE ? OR pp.name LIKE ?)",
      );
      const pattern = `%${searchTerm}%`;
      params.push(pattern, pattern, pattern, pattern);
    }

    const whereClause = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
    const baseJoins = `
       FROM subscriptions sub
       JOIN users         u  ON u.id  = sub.user_id
       JOIN seats         s  ON s.id  = sub.seat_id
       JOIN pricing_plans pp ON pp.id = sub.pricing_plan_id
       ${whereClause}`;

    const selectColumns = `
       SELECT
         sub.id,
         sub.start_date,
         sub.end_date,
         sub.shift,
         sub.payment_status,
         sub.amount_paid,
         sub.created_at,
         u.id              AS user_id,
         u.name            AS user_name,
         u.email           AS user_email,
         s.id              AS seat_id,
         s.seat_identifier,
         pp.id             AS pricing_plan_id,
         pp.name           AS plan_name,
         pp.duration_type,
         pp.price`;

    // P2: Always enforce pagination (default page=1, limit=50, max=200).
    const pageNum = Math.max(1, Number.parseInt(String(page ?? 1), 10) || 1);
    const limitNum = Math.min(
      200,
      Math.max(1, Number.parseInt(String(limit ?? 50), 10) || 50),
    );
    const offset = (pageNum - 1) * limitNum;

    const [[countRow]] = await pool.query<
      (RowDataPacket & { total: number })[]
    >(`SELECT COUNT(*) AS total ${baseJoins}`, params);
    const total = Number(countRow?.total ?? 0);

    const [rows] = await pool.query<RowDataPacket[]>(
      `${selectColumns}
       ${baseJoins}
       ORDER BY sub.created_at DESC, sub.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limitNum, offset],
    );

    return {
      count: total,
      bookings: rows,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    };
  }

  /** Staff seat reassignment — delegates to shared moveSubscriptionSeat() (A5). */
  async reassignBooking(subscriptionId: number, newSeatId: unknown) {
    if (!newSeatId || typeof newSeatId !== "number" || newSeatId < 1) {
      throw new AppError(422, "new_seat_id (number) is required.");
    }

    const result = await withTransaction((conn) =>
      this.moveSubscriptionSeat(conn, subscriptionId, newSeatId, {
        requireCompletedAndActive: true,
        ownerId: null,
        sameSeatMessage: "New seat is the same as the current seat.",
        notFoundSeatMessage: "New seat not found.",
        notOperationalMessage: "New seat is not operational.",
        noFutureAllocationsMessage: "No future allocations to reassign.",
        conflictMessage: "New seat has conflicting allocations.",
      }),
    );

    return {
      message: "Booking reassigned successfully.",
      ...result,
    };
  }

  /** Student seat change — delegates to shared moveSubscriptionSeat() (A5). */
  async changeBookingSeat(
    userId: number,
    subscriptionId: number,
    newSeatId: unknown,
  ) {
    if (
      !Number.isInteger(subscriptionId) ||
      subscriptionId < 1 ||
      !Number.isInteger(newSeatId) ||
      (newSeatId as number) < 1
    ) {
      throw new AppError(
        422,
        "A valid subscription id and new_seat_id are required.",
      );
    }

    const result = await withTransaction((conn) =>
      this.moveSubscriptionSeat(conn, subscriptionId, newSeatId as number, {
        requireCompletedAndActive: false,
        ownerId: userId,
        sameSeatMessage:
          "The selected cubicle is already assigned to this subscription.",
        notFoundSeatMessage: "New cubicle not found.",
        notOperationalMessage: "New cubicle is not operational.",
        noFutureAllocationsMessage:
          "This subscription has no remaining allocations to change.",
        conflictMessage: "The selected cubicle has a conflicting allocation.",
      }),
    );

    return {
      message: "Cubicle changed successfully.",
      subscription_id: result.subscription_id,
      seat_id: result.new_seat_id,
      seat_identifier: result.new_seat_identifier,
      allocations_moved: result.allocations_moved,
    };
  }

  /**
   * Single locked seat-move flow shared by both staff reassignment and student
   * seat changes (eliminates A5 duplication and keeps seat_slot_allocations in sync).
   */
  async moveSubscriptionSeat(
    conn: PoolConnection,
    subscriptionId: number,
    newSeatId: number,
    options: {
      requireCompletedAndActive: boolean;
      ownerId: number | null;
      sameSeatMessage: string;
      notFoundSeatMessage: string;
      notOperationalMessage: string;
      noFutureAllocationsMessage: string;
      conflictMessage: string;
    },
  ): Promise<MoveSeatResult> {
    const today = todayIST();

    const subQuery = options.requireCompletedAndActive
      ? `SELECT id, user_id, seat_id, shift FROM subscriptions
         WHERE id = ? AND payment_status = 'completed' AND end_date >= ?
         LIMIT 1 FOR UPDATE`
      : `SELECT id, user_id, seat_id, shift FROM subscriptions
         WHERE id = ? LIMIT 1 FOR UPDATE`;
    const subParams = options.requireCompletedAndActive
      ? [subscriptionId, today]
      : [subscriptionId];

    const [subRows] = await conn.query<RowDataPacket[]>(subQuery, subParams);
    if (!subRows.length) {
      throw new AppError(404, "Subscription not found.");
    }
    const sub = subRows[0];

    if (options.ownerId !== null && Number(sub.user_id) !== options.ownerId) {
      throw new AppError(
        403,
        "You can only change the seat for your own subscription.",
      );
    }
    if (Number(sub.seat_id) === newSeatId) {
      throw new AppError(400, options.sameSeatMessage);
    }

    const [newSeatRows] = await conn.query<RowDataPacket[]>(
      "SELECT id, seat_identifier, is_operational FROM seats WHERE id = ? LIMIT 1 FOR UPDATE",
      [newSeatId],
    );
    if (!newSeatRows.length) {
      throw new AppError(404, options.notFoundSeatMessage);
    }
    if (!newSeatRows[0].is_operational) {
      throw new AppError(409, options.notOperationalMessage);
    }

    const [futureAllocs] = await conn.query<RowDataPacket[]>(
      `SELECT id, allocation_date, shift FROM seat_allocations
       WHERE subscription_id = ? AND allocation_date >= ?
       ORDER BY allocation_date FOR UPDATE`,
      [subscriptionId, today],
    );
    if (!futureAllocs.length) {
      throw new AppError(400, options.noFutureAllocationsMessage);
    }

    const futureDates = futureAllocs.map((a) => a.allocation_date);
    const blockedShifts = conflictingShifts(sub.shift as Shift);
    const [collisions] = await conn.query<RowDataPacket[]>(
      `SELECT id, allocation_date, shift FROM seat_allocations
       WHERE seat_id = ? AND allocation_date IN (?) AND shift IN (?)
       LIMIT 1 FOR UPDATE`,
      [newSeatId, futureDates, blockedShifts],
    );
    if (collisions.length > 0) {
      const c = collisions[0];
      throw new AppError(409, options.conflictMessage, {
        error: options.conflictMessage,
        conflict: {
          allocation_date: c.allocation_date,
          existing_shift: c.shift,
        },
      });
    }

    const allocIds = futureAllocs.map((a) => a.id);
    await conn.query(
      "UPDATE seat_allocations SET seat_id = ? WHERE id IN (?)",
      [newSeatId, allocIds],
    );
    await conn.query(
      "UPDATE seat_slot_allocations SET seat_id = ? WHERE subscription_id = ? AND allocation_date >= ?",
      [newSeatId, subscriptionId, today],
    );
    await conn.query("UPDATE subscriptions SET seat_id = ? WHERE id = ?", [
      newSeatId,
      subscriptionId,
    ]);

    return {
      subscription_id: subscriptionId,
      old_seat_id: Number(sub.seat_id),
      new_seat_id: newSeatId,
      new_seat_identifier: String(newSeatRows[0].seat_identifier),
      allocations_moved: allocIds.length,
    };
  }
}

export const bookingService = new BookingService();
