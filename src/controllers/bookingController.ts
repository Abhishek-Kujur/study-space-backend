import { Request, Response, NextFunction } from 'express';
import { RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import pool from '../db';
import { expandDateRange, isValidDate, todayUTC } from '../utils/dateHelpers';

const VALID_SHIFTS = ['full', 'first_half', 'second_half'] as const;
type Shift = typeof VALID_SHIFTS[number];

function conflictingShifts(shift: Shift): string[] {
  switch (shift) {
    case 'full':        return ['full', 'first_half', 'second_half'];
    case 'first_half':  return ['full', 'first_half'];
    case 'second_half': return ['full', 'second_half'];
  }
}

// ─────────────────────────────────────────────────────────────
// POST /api/bookings  — Protected: student only
// ─────────────────────────────────────────────────────────────
export const createBooking = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const conn = await pool.getConnection();

  try {
    const { seat_id, pricing_plan_id, start_date, end_date, shift, use_wallet_credit } = req.body;
    const userId = req.user!.id;

    // ── Validate inputs ───────────────────────────────────────
    const errors: string[] = [];
    if (!seat_id         || typeof seat_id         !== 'number') errors.push('seat_id must be a number.');
    if (!pricing_plan_id || typeof pricing_plan_id !== 'number') errors.push('pricing_plan_id must be a number.');
    if (!isValidDate(start_date)) errors.push('start_date must be a valid YYYY-MM-DD date.');
    if (!isValidDate(end_date))   errors.push('end_date must be a valid YYYY-MM-DD date.');
    if (!shift || !VALID_SHIFTS.includes(shift as Shift)) {
      errors.push(`shift must be one of: ${VALID_SHIFTS.join(', ')}.`);
    }

    if (errors.length) {
      conn.release();
      res.status(422).json({ error: 'Validation failed.', details: errors });
      return;
    }

    const shiftVal  = shift      as Shift;
    const startStr  = start_date as string;
    const endStr    = end_date   as string;

    if (endStr < startStr) {
      conn.release();
      res.status(422).json({ error: 'end_date must be on or after start_date.' });
      return;
    }

    if (startStr < todayUTC()) {
      conn.release();
      res.status(422).json({ error: 'start_date cannot be in the past.' });
      return;
    }

    // ── Expand date range ─────────────────────────────────────
    let allDates: string[];
    try {
      allDates = expandDateRange(startStr, endStr);
    } catch (e: any) {
      conn.release();
      res.status(422).json({ error: e.message });
      return;
    }

    // ── Check for library closure overlap ─────────────────────
    const [closureRows] = await pool.query<RowDataPacket[]>(
      'SELECT closure_date FROM library_closures WHERE closure_date IN (?)',
      [allDates]
    );
    if (closureRows.length > 0) {
      conn.release();
      res.status(409).json({
        error: 'Booking dates overlap with library closures.',
        closure_dates: closureRows.map((r: any) => r.closure_date),
      });
      return;
    }

    // ── Validate seat and pricing plan exist ──────────────────
    const [[seatRows], [planRows]] = await Promise.all([
      pool.query<RowDataPacket[]>(
        'SELECT id, seat_identifier, is_operational FROM seats WHERE id = ? LIMIT 1',
        [seat_id]
      ),
      pool.query<RowDataPacket[]>(
        'SELECT id, name, duration_type, shift_type, price FROM pricing_plans WHERE id = ? AND is_active = TRUE LIMIT 1',
        [pricing_plan_id]
      ),
    ]);

    if (!seatRows.length) {
      conn.release();
      res.status(404).json({ error: 'Seat not found.' });
      return;
    }
    if (!(seatRows[0] as any).is_operational) {
      conn.release();
      res.status(409).json({ error: 'This seat is not currently operational.' });
      return;
    }
    if (!planRows.length) {
      conn.release();
      res.status(404).json({ error: 'Pricing plan not found or inactive.' });
      return;
    }

    const plan = planRows[0] as any;
    if (plan.shift_type !== shiftVal) {
      conn.release();
      res.status(422).json({
        error: `The selected pricing plan (${plan.name}) is for shift '${plan.shift_type}', but booking shift is '${shiftVal}'.`,
      });
      return;
    }

    // ══════════════════════════════════════════════════════════
    //  TRANSACTION START
    // ══════════════════════════════════════════════════════════
    await conn.beginTransaction();

    try {
      // ── Collision check (locked read) ─────────────────────
      const blockedShifts = conflictingShifts(shiftVal);

      const [conflicts] = await conn.query<RowDataPacket[]>(
        `SELECT sa.id, sa.allocation_date, sa.shift
         FROM seat_allocations sa
         WHERE sa.seat_id         = ?
           AND sa.allocation_date IN (?)
           AND sa.shift           IN (?)
         LIMIT 1
         FOR UPDATE`,
        [seat_id, allDates, blockedShifts]
      );

      if (conflicts.length > 0) {
        await conn.rollback();
        conn.release();
        const conflict = conflicts[0] as any;
        res.status(409).json({
          error: 'Seat is not available for the requested dates and shift.',
          conflict: {
            allocation_date: conflict.allocation_date,
            existing_shift:  conflict.shift,
            requested_shift: shiftVal,
          },
        });
        return;
      }

      // ── Wallet credit deduction (optional) ────────────────
      let discount = 0;
      let amountPaid = Number(plan.price);

      if (use_wallet_credit === true) {
        // Lock user row to read credit_balance
        const [userRows] = await conn.query<RowDataPacket[]>(
          'SELECT credit_balance FROM users WHERE id = ? FOR UPDATE',
          [userId]
        );
        const creditBalance = Number((userRows[0] as any).credit_balance);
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
        [userId, seat_id, pricing_plan_id, startStr, endStr, shiftVal, amountPaid]
      );
      const subscriptionId = subResult.insertId;

      // ── Bulk-insert seat_allocations ───────────────────────
      const allocationRows = allDates.map((date) => [seat_id, subscriptionId, date, shiftVal]);
      await conn.query<ResultSetHeader>(
        `INSERT INTO seat_allocations (seat_id, subscription_id, allocation_date, shift)
         VALUES ?`,
        [allocationRows]
      );

      // ── Commit ────────────────────────────────────────────
      await conn.commit();
      conn.release();

      res.status(201).json({
        message: 'Booking created successfully.',
        subscription: {
          id:              subscriptionId,
          user_id:         userId,
          seat_id,
          pricing_plan_id,
          seat_identifier: (seatRows[0] as any).seat_identifier,
          plan_name:       plan.name,
          price:           plan.price,
          wallet_discount: discount,
          amount_paid:     amountPaid,
          start_date:      startStr,
          end_date:        endStr,
          shift:           shiftVal,
          payment_status:  'completed',
          days_booked:     allDates.length,
        },
      });
    } catch (txErr) {
      await conn.rollback();
      conn.release();
      throw txErr;
    }
  } catch (err) {
    try { conn.release(); } catch (_) { /* already released */ }
    next(err);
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

    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT
         sub.id,
         sub.start_date,
         sub.end_date,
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
         pp.price
       FROM subscriptions sub
       JOIN seats         s  ON s.id  = sub.seat_id
       JOIN pricing_plans pp ON pp.id = sub.pricing_plan_id
       WHERE sub.user_id = ?
       ORDER BY sub.created_at DESC`,
      [userId]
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
// GET /api/bookings  — Protected: manager/admin
// ─────────────────────────────────────────────────────────────
export const getAllBookings = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { payment_status, shift, seat_id, user_id } = req.query;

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

    const whereClause = filters.length ? `WHERE ${filters.join(' AND ')}` : '';

    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT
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
         pp.price
       FROM subscriptions sub
       JOIN users         u  ON u.id  = sub.user_id
       JOIN seats         s  ON s.id  = sub.seat_id
       JOIN pricing_plans pp ON pp.id = sub.pricing_plan_id
       ${whereClause}
       ORDER BY sub.created_at DESC`,
      params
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

    await conn.beginTransaction();

    // Verify subscription exists
    const [subRows] = await conn.query<RowDataPacket[]>(
      `SELECT id, seat_id, shift FROM subscriptions
       WHERE id = ? AND payment_status = 'completed' AND end_date >= CURDATE()
       LIMIT 1 FOR UPDATE`,
      [subscriptionId]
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
       WHERE subscription_id = ? AND allocation_date >= CURDATE()
       FOR UPDATE`,
      [subscriptionId]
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

    const [targetAllocations] = await conn.query<RowDataPacket[]>(
      `SELECT id, allocation_date, shift FROM seat_allocations
       WHERE subscription_id = ? AND allocation_date >= CURDATE()
       ORDER BY allocation_date FOR UPDATE`,
      [subscriptionId]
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
         AND moving.allocation_date >= CURDATE()
         AND destination.shift IN (?)
       ORDER BY destination.allocation_date
       FOR UPDATE`,
      [subscriptionId, newSeatId, blockedShifts]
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
      'UPDATE seat_allocations SET seat_id = ? WHERE subscription_id = ? AND allocation_date >= CURDATE()',
      [newSeatId, subscriptionId]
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
