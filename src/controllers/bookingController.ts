import { Request, Response, NextFunction } from 'express';
import { PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import pool from '../db';
import { isValidDate, todayIST } from '../utils/dateHelpers';
import { calculateBookingSchedule, type Duration } from '../utils/bookingSchedule';

const VALID_SHIFTS = ['full', 'first_half', 'second_half'] as const;
type Shift = typeof VALID_SHIFTS[number];

function conflictingShifts(shift: Shift): string[] {
  switch (shift) {
    case 'full':        return ['full', 'first_half', 'second_half'];
    case 'first_half':  return ['full', 'first_half'];
    case 'second_half': return ['full', 'second_half'];
  }
}

type StudentAllocation = {
  allocation_date: string;
  shift: Shift;
  subscription_id: number;
  seat_identifier: string;
  start_date: string;
  end_date: string;
};

function findStudentConflict(
  dates: string[],
  allocations: StudentAllocation[],
  requestedShift: Shift,
  duration: Duration
) {
  const allocationsByDate = new Map<string, StudentAllocation[]>();
  for (const allocation of allocations) {
    const existing = allocationsByDate.get(allocation.allocation_date) ?? [];
    existing.push(allocation);
    allocationsByDate.set(allocation.allocation_date, existing);
  }

  const occupiedDays = dates.flatMap((date) => {
    const passes = allocationsByDate.get(date);
    return passes ? [{ allocation_date: date, passes }] : [];
  });
  const fullDay = occupiedDays.find(({ passes }) =>
    passes.some((pass) => pass.shift === 'full') ||
    (passes.some((pass) => pass.shift === 'first_half') &&
     passes.some((pass) => pass.shift === 'second_half'))
  );
  if (fullDay) {
    return { error: 'You already have full-day coverage on this date.', conflict: fullDay };
  }
  if (requestedShift !== 'full') {
    const duplicate = occupiedDays.find(({ passes }) => passes.some((pass) => pass.shift === requestedShift));
    if (duplicate) {
      return {
        error: 'You already have a booking for this shift on overlapping dates. You can only add the complementary half-shift or non-overlapping dates.',
        conflict: duplicate,
      };
    }
  } else if (duration !== 'daily' && occupiedDays.length > 0) {
    return {
      error: 'A Weekly or Monthly Full Day pass cannot overlap an existing active subscription. Book non-overlapping dates or add the complementary half-shift instead.',
      conflict: occupiedDays[0],
    };
  }

  return null;
}

// ─────────────────────────────────────────────────────────────
// POST /api/bookings  — Protected: student only
// ─────────────────────────────────────────────────────────────
export const createBooking = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  let conn: PoolConnection | undefined;
  let transactionOpen = false;

  try {
    const { seat_id, pricing_plan_id, start_date, shift, use_wallet_credit } = req.body ?? {};
    const userId = req.user!.id;
    if (!Number.isSafeInteger(seat_id) || seat_id < 1 ||
        !Number.isSafeInteger(pricing_plan_id) || pricing_plan_id < 1 ||
        !isValidDate(start_date) || !VALID_SHIFTS.includes(shift)) {
      res.status(422).json({ error: 'Provide a valid seat_id, pricing_plan_id, start_date, and shift.' });
      return;
    }
    const today = todayIST();
    if (start_date < today) {
      res.status(422).json({ error: 'start_date cannot be in the past.' });
      return;
    }

    conn = await pool.getConnection();
    await conn.beginTransaction();
    transactionOpen = true;

    const [[plan]] = await conn.query<(RowDataPacket & {
      name: string; duration_type: Duration; shift_type: Shift; price: string;
    })[]>(
      `SELECT name, duration_type, shift_type, price FROM pricing_plans
       WHERE id = ? AND is_active = TRUE LOCK IN SHARE MODE`,
      [pricing_plan_id]
    );
    if (!plan) {
      res.status(404).json({ error: 'Pricing plan not found or inactive.' });
      return;
    }
    if (plan.shift_type !== shift) {
      res.status(422).json({ error: 'The requested shift does not match the selected pricing plan.' });
      return;
    }

    const schedule = await calculateBookingSchedule(conn, start_date, plan.duration_type, true);
    if (!schedule) {
      res.status(409).json({ error: 'The library is closed on the selected start date.', closure_dates: [start_date] });
      return;
    }
    const { allocationDates, endDate, closedDaysSkipped } = schedule;

    // Serialize bookings for this student even when they have no allocations yet.
    const [[student]] = await conn.query<(RowDataPacket & { credit_balance: string })[]>(
      'SELECT credit_balance FROM users WHERE id = ? FOR UPDATE',
      [userId]
    );
    if (!student) {
      res.status(401).json({ error: 'User account no longer exists.' });
      return;
    }

    const [studentAllocations] = await conn.query<(RowDataPacket & StudentAllocation)[]>(
      `SELECT DATE_FORMAT(sa.allocation_date, '%Y-%m-%d') AS allocation_date,
              sa.shift, sub.id AS subscription_id, st.seat_identifier,
              DATE_FORMAT(sub.start_date, '%Y-%m-%d') AS start_date,
              DATE_FORMAT(sub.end_date, '%Y-%m-%d') AS end_date
       FROM subscriptions sub
       JOIN seat_allocations sa ON sa.subscription_id = sub.id
       JOIN seats st ON st.id = sa.seat_id
       WHERE sub.user_id = ? AND sub.payment_status = 'completed' AND sa.allocation_date IN (?)
       FOR UPDATE`,
      [userId, allocationDates]
    );
    const studentConflict = findStudentConflict(allocationDates, studentAllocations, shift, plan.duration_type);
    if (studentConflict) {
      await conn.rollback();
      transactionOpen = false;
      res.status(409).json(studentConflict);
      return;
    }

    const [[seat]] = await conn.query<RowDataPacket[]>(
      'SELECT seat_identifier, is_operational FROM seats WHERE id = ? FOR UPDATE',
      [seat_id]
    );
    if (!seat) {
      res.status(404).json({ error: 'Seat not found.' });
      return;
    }
    if (!seat.is_operational) {
      res.status(409).json({ error: 'This seat is not currently operational.' });
      return;
    }

    const [conflicts] = await conn.query<RowDataPacket[]>(
      `SELECT allocation_date, shift FROM seat_allocations
       WHERE seat_id = ? AND allocation_date IN (?) AND shift IN (?)
       LIMIT 1 FOR UPDATE`,
      [seat_id, allocationDates, conflictingShifts(plan.shift_type)]
    );
    if (conflicts.length) {
      res.status(409).json({
        error: 'Seat is not available for the requested dates and shift.',
        conflict: {
          allocation_date: conflicts[0].allocation_date,
          existing_shift: conflicts[0].shift,
          requested_shift: shift,
        },
      });
      return;
    }

    // ── Wallet credit deduction (optional) ────────────────
    let discount = 0;
    let amountPaid = Number(plan.price);

    if (use_wallet_credit === true) {
      const creditBalance = Number(student.credit_balance);
      discount = Math.min(Number(plan.price), creditBalance);

      if (discount > 0) {
        amountPaid = Number(plan.price) - discount;

        // Deduct from user balance
        await conn.query(
          'UPDATE users SET credit_balance = credit_balance - ? WHERE id = ?',
          [discount, userId]
        );

        // Log wallet transaction
        await conn.query<ResultSetHeader>(
          `INSERT INTO wallet_transactions (user_id, amount, type, status, description)
           VALUES (?, ?, 'booking_deduction', 'completed', ?)`,
          [userId, discount, `Wallet credit applied to booking`]
        );
      }
    }

    // ── Insert subscription ───────────────────────────────
    const [subResult] = await conn.query<ResultSetHeader>(
      `INSERT INTO subscriptions
         (user_id, seat_id, pricing_plan_id, start_date, end_date, shift, payment_status, amount_paid)
       VALUES (?, ?, ?, ?, ?, ?, 'completed', ?)`,
      [userId, seat_id, pricing_plan_id, start_date, endDate, shift, amountPaid]
    );
    const subscriptionId = subResult.insertId;

    // ── Bulk-insert seat_allocations ───────────────────────
    const allocationRows = allocationDates.map((date) => [seat_id, subscriptionId, date, shift]);
    await conn.query<ResultSetHeader>(
      `INSERT INTO seat_allocations (seat_id, subscription_id, allocation_date, shift)
       VALUES ?`,
      [allocationRows]
    );

    // Sync persisted status when the newly booked range covers today (IST)
    if (allocationDates.includes(today)) {
      await conn.query(
        `UPDATE users
         SET status = 'active'
         WHERE id = ?
           AND status != 'blacklisted'`,
        [userId]
      );
    }

    // ── Commit ────────────────────────────────────────────
    await conn.commit();
    transactionOpen = false;

    res.status(201).json({
      message: 'Booking created successfully.',
      subscription: {
        id:              subscriptionId,
        user_id:         userId,
        seat_id,
        pricing_plan_id,
        seat_identifier: seat.seat_identifier,
        plan_name:       plan.name,
        price:           plan.price,
        wallet_discount: discount,
        amount_paid:     amountPaid,
        start_date:      start_date,
        end_date:        endDate,
        shift:           shift,
        payment_status:  'completed',
        days_booked:     allocationDates.length,
        closed_days_skipped: closedDaysSkipped,
      },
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

// ─────────────────────────────────────────────────────────────
// GET /api/bookings/my  — Protected: student only
// ─────────────────────────────────────────────────────────────
export const getMyBookings = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const userId = req.user!.id;

    const [rows] = await pool.query<(RowDataPacket & {
      id: number; allocation_date: string | null;
    })[]>(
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
      [todayIST(), userId]
    );

    const bookingsById = new Map<number, { allocation_dates: string[]; [key: string]: unknown }>();
    for (const { allocation_date, ...subscription } of rows) {
      let booking = bookingsById.get(subscription.id);
      if (!booking) {
        booking = { ...subscription, allocation_dates: [] };
        bookingsById.set(subscription.id, booking);
      }
      if (allocation_date) booking.allocation_dates.push(allocation_date);
    }
    const bookings = [...bookingsById.values()];
    res.status(200).json({ count: bookings.length, bookings });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// GET /api/bookings  — Protected: manager/admin
// Supports optional pagination (?page=1&limit=50&search=) alongside filters
// ─────────────────────────────────────────────────────────────
export const getAllBookings = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { payment_status, shift, seat_id, user_id, search, page, limit } = req.query;

    const filters: string[] = [];
    const params:  unknown[] = [];

    if (payment_status && ['pending', 'completed'].includes(payment_status as string)) {
      filters.push('sub.payment_status = ?');
      params.push(payment_status);
    }
    if (shift && ['full', 'first_half', 'second_half'].includes(shift as string)) {
      filters.push('sub.shift = ?');
      params.push(shift);
    }
    if (seat_id && !isNaN(Number(seat_id))) {
      filters.push('sub.seat_id = ?');
      params.push(Number(seat_id));
    }
    if (user_id && !isNaN(Number(user_id))) {
      filters.push('sub.user_id = ?');
      params.push(Number(user_id));
    }

    const searchTerm = typeof search === 'string' ? search.trim() : '';
    if (searchTerm) {
      filters.push('(u.name LIKE ? OR u.email LIKE ? OR s.seat_identifier LIKE ? OR pp.name LIKE ?)');
      const pattern = `%${searchTerm}%`;
      params.push(pattern, pattern, pattern, pattern);
    }

    const whereClause = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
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

    const hasPage = page !== undefined && String(page).trim() !== '';

    if (hasPage) {
      const pageNum = Math.max(1, Number.parseInt(String(page), 10) || 1);
      const limitNum = Math.min(200, Math.max(1, Number.parseInt(String(limit ?? 50), 10) || 50));
      const offset = (pageNum - 1) * limitNum;

      const [[countRow]] = await pool.query<(RowDataPacket & { total: number })[]>(
        `SELECT COUNT(*) AS total ${baseJoins}`,
        params
      );
      const total = Number(countRow?.total ?? 0);

      const [rows] = await pool.query<RowDataPacket[]>(
        `${selectColumns}
         ${baseJoins}
         ORDER BY sub.created_at DESC, sub.id DESC
         LIMIT ? OFFSET ?`,
        [...params, limitNum, offset]
      );

      res.status(200).json({
        data: rows,
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          totalPages: Math.ceil(total / limitNum),
        },
      });
      return;
    }

    const hasLimit = limit !== undefined && String(limit).trim() !== '';
    const limitNum = hasLimit
      ? Math.min(200, Math.max(1, Number.parseInt(String(limit), 10) || 50))
      : null;

    const [rows] = await pool.query<RowDataPacket[]>(
      `${selectColumns}
       ${baseJoins}
       ORDER BY sub.created_at DESC, sub.id DESC${limitNum !== null ? ' LIMIT ?' : ''}`,
      limitNum !== null ? [...params, limitNum] : params
    );

    res.status(200).json({
      count: rows.length,
      bookings: rows,
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /api/bookings/:id/reassign  — Protected: manager/admin
// Moves all future allocations to new_seat_id via ACID transaction
// ─────────────────────────────────────────────────────────────
export const reassignBooking = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const conn = await pool.getConnection();
  try {
    const subscriptionId = Number(req.params.id);
    const { new_seat_id } = req.body;

    if (!new_seat_id || typeof new_seat_id !== 'number') {
      conn.release();
      res.status(422).json({ error: 'new_seat_id (number) is required.' });
      return;
    }

    const today = todayIST();
    await conn.beginTransaction();

    // Verify subscription exists
    const [subRows] = await conn.query<RowDataPacket[]>(
      `SELECT id, seat_id, shift FROM subscriptions
       WHERE id = ? AND payment_status = 'completed' AND end_date >= ?
       LIMIT 1 FOR UPDATE`,
      [subscriptionId, today]
    );
    if (!subRows.length) {
      await conn.rollback();
      conn.release();
      res.status(404).json({ error: 'Subscription not found.' });
      return;
    }
    const sub = subRows[0] as any;

    if (sub.seat_id === new_seat_id) {
      await conn.rollback();
      conn.release();
      res.status(400).json({ error: 'New seat is the same as the current seat.' });
      return;
    }

    // Verify new seat is operational
    const [newSeatRows] = await conn.query<RowDataPacket[]>(
      'SELECT id, seat_identifier, is_operational FROM seats WHERE id = ? LIMIT 1 FOR UPDATE',
      [new_seat_id]
    );
    if (!newSeatRows.length) {
      await conn.rollback();
      conn.release();
      res.status(404).json({ error: 'New seat not found.' });
      return;
    }
    if (!(newSeatRows[0] as any).is_operational) {
      await conn.rollback();
      conn.release();
      res.status(409).json({ error: 'New seat is not operational.' });
      return;
    }

    // Get future allocations for this subscription
    const [futureAllocs] = await conn.query<RowDataPacket[]>(
      `SELECT id, allocation_date, shift FROM seat_allocations
       WHERE subscription_id = ? AND allocation_date >= ?
       FOR UPDATE`,
      [subscriptionId, today]
    );

    if (!futureAllocs.length) {
      await conn.rollback();
      conn.release();
      res.status(400).json({ error: 'No future allocations to reassign.' });
      return;
    }

    // Check for collisions on the new seat
    const futureDates = (futureAllocs as any[]).map(a => a.allocation_date);
    const shiftVal = sub.shift as Shift;
    const blockedShifts = conflictingShifts(shiftVal);

    const [collisions] = await conn.query<RowDataPacket[]>(
      `SELECT id, allocation_date, shift FROM seat_allocations
       WHERE seat_id = ?
         AND allocation_date IN (?)
         AND shift IN (?)
       LIMIT 1
       FOR UPDATE`,
      [new_seat_id, futureDates, blockedShifts]
    );

    if (collisions.length > 0) {
      await conn.rollback();
      conn.release();
      const c = collisions[0] as any;
      res.status(409).json({
        error: 'New seat has conflicting allocations.',
        conflict: {
          allocation_date: c.allocation_date,
          existing_shift: c.shift,
        },
      });
      return;
    }

    // Move future allocations to new seat
    const allocIds = (futureAllocs as any[]).map(a => a.id);
    await conn.query(
      'UPDATE seat_allocations SET seat_id = ? WHERE id IN (?)',
      [new_seat_id, allocIds]
    );

    // Update subscription's seat_id
    await conn.query(
      'UPDATE subscriptions SET seat_id = ? WHERE id = ?',
      [new_seat_id, subscriptionId]
    );

    await conn.commit();
    conn.release();

    res.status(200).json({
      message: 'Booking reassigned successfully.',
      subscription_id: subscriptionId,
      old_seat_id: sub.seat_id,
      new_seat_id,
      new_seat_identifier: (newSeatRows[0] as any).seat_identifier,
      allocations_moved: allocIds.length,
    });
  } catch (err) {
    await conn.rollback();
    try { conn.release(); } catch (_) {}
    next(err);
  }
};

// POST /api/bookings/:id/change-seat — Protected: student owner only
export const changeBookingSeat = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const conn = await pool.getConnection();
  let inTransaction = false;
  try {
    const subscriptionId = Number(req.params.id);
    const newSeatId = req.body?.new_seat_id;
    if (!Number.isInteger(subscriptionId) || subscriptionId < 1 || !Number.isInteger(newSeatId) || newSeatId < 1) {
      res.status(422).json({ error: 'A valid subscription id and new_seat_id are required.' });
      return;
    }

    await conn.beginTransaction();
    inTransaction = true;

    const [subscriptionRows] = await conn.query<RowDataPacket[]>(
      `SELECT id, user_id, seat_id, shift
       FROM subscriptions WHERE id = ? LIMIT 1 FOR UPDATE`,
      [subscriptionId]
    );
    if (!subscriptionRows.length) {
      await conn.rollback();
      inTransaction = false;
      res.status(404).json({ error: 'Subscription not found.' });
      return;
    }
    const subscription = subscriptionRows[0];
    if (Number(subscription.user_id) !== req.user!.id) {
      await conn.rollback();
      inTransaction = false;
      res.status(403).json({ error: 'You can only change the seat for your own subscription.' });
      return;
    }
    if (Number(subscription.seat_id) === newSeatId) {
      await conn.rollback();
      inTransaction = false;
      res.status(400).json({ error: 'The selected cubicle is already assigned to this subscription.' });
      return;
    }

    const [seatRows] = await conn.query<RowDataPacket[]>(
      'SELECT id, seat_identifier, is_operational FROM seats WHERE id = ? LIMIT 1 FOR UPDATE',
      [newSeatId]
    );
    if (!seatRows.length) {
      await conn.rollback();
      inTransaction = false;
      res.status(404).json({ error: 'New cubicle not found.' });
      return;
    }
    if (!seatRows[0].is_operational) {
      await conn.rollback();
      inTransaction = false;
      res.status(409).json({ error: 'New cubicle is not operational.' });
      return;
    }

    const today = todayIST();
    const [targetAllocations] = await conn.query<RowDataPacket[]>(
      `SELECT id, allocation_date, shift FROM seat_allocations
       WHERE subscription_id = ? AND allocation_date >= ?
       ORDER BY allocation_date FOR UPDATE`,
      [subscriptionId, today]
    );
    if (!targetAllocations.length) {
      await conn.rollback();
      inTransaction = false;
      res.status(400).json({ error: 'This subscription has no remaining allocations to change.' });
      return;
    }

    const blockedShifts = conflictingShifts(subscription.shift as Shift);
    const [conflicts] = await conn.query<RowDataPacket[]>(
      `SELECT destination.id, destination.allocation_date, destination.shift
       FROM seat_allocations AS destination
       INNER JOIN seat_allocations AS moving
         ON moving.allocation_date = destination.allocation_date
        AND moving.subscription_id = ?
       WHERE destination.seat_id = ?
         AND moving.allocation_date >= ?
         AND destination.shift IN (?)
       ORDER BY destination.allocation_date
       FOR UPDATE`,
      [subscriptionId, newSeatId, today, blockedShifts]
    );
    if (conflicts.length) {
      await conn.rollback();
      inTransaction = false;
      const conflict = conflicts[0];
      res.status(409).json({
        error: 'The selected cubicle has a conflicting allocation.',
        conflict: { allocation_date: conflict.allocation_date, shift: conflict.shift },
      });
      return;
    }

    await conn.query(
      'UPDATE seat_allocations SET seat_id = ? WHERE subscription_id = ? AND allocation_date >= ?',
      [newSeatId, subscriptionId, today]
    );
    await conn.query('UPDATE subscriptions SET seat_id = ? WHERE id = ?', [newSeatId, subscriptionId]);
    await conn.commit();
    inTransaction = false;

    res.status(200).json({
      message: 'Cubicle changed successfully.',
      subscription_id: subscriptionId,
      seat_id: newSeatId,
      seat_identifier: seatRows[0].seat_identifier,
      allocations_moved: targetAllocations.length,
    });
  } catch (error) {
    if (inTransaction) await conn.rollback();
    next(error);
  } finally {
    conn.release();
  }
};
