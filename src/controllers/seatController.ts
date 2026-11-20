import { Request, Response, NextFunction } from 'express';
import { RowDataPacket } from 'mysql2/promise';
import { isValidDate } from '../utils/dateHelpers';
import pool from '../db';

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
// GET /api/seats/availability
// ─────────────────────────────────────────────────────────────
export const getAvailableSeats = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { start_date, end_date, shift } = req.query;

    const errors: string[] = [];
    if (!isValidDate(start_date)) errors.push('start_date must be a valid YYYY-MM-DD date.');
    if (!isValidDate(end_date))   errors.push('end_date must be a valid YYYY-MM-DD date.');
    if (!shift || !VALID_SHIFTS.includes(shift as Shift)) {
      errors.push(`shift must be one of: ${VALID_SHIFTS.join(', ')}.`);
    }

    if (errors.length) {
      res.status(422).json({ error: 'Validation failed.', details: errors });
      return;
    }

    const startStr = start_date as string;
    const endStr   = end_date   as string;
    const shiftVal = shift       as Shift;

    if (endStr < startStr) {
      res.status(422).json({ error: 'end_date must be on or after start_date.' });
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
             AND sa.allocation_date BETWEEN ? AND ?
             AND sa.shift          IN (?)
         )
       ORDER BY s.seat_identifier`,
      [startStr, endStr, blockedShifts]
    );

    res.status(200).json({
      query: { start_date: startStr, end_date: endStr, shift: shiftVal },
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
  next: NextFunction
): Promise<void> => {
  try {
    const date = typeof req.query.date === 'string' ? req.query.date : null;
    const shift = typeof req.query.shift === 'string' ? req.query.shift : 'all';
    if (date && !isValidDate(date)) {
      res.status(422).json({ error: 'date must be a valid YYYY-MM-DD date.' });
      return;
    }
    if (!['all', ...VALID_SHIFTS].includes(shift)) {
      res.status(422).json({ error: 'shift must be all, full, first_half, or second_half.' });
      return;
    }

    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT s.id, s.seat_identifier, s.seat_identifier AS seat_number,
              s.is_operational, sa.id AS allocation_id, sa.shift,
              u.id AS user_id, u.name AS user_name, u.email AS user_email,
              sub.start_date, sub.end_date
       FROM seats s
       LEFT JOIN seat_allocations sa
         ON sa.seat_id = s.id
        AND sa.allocation_date = COALESCE(?, CURDATE())
        AND (? = 'all' OR sa.shift = ?)
       LEFT JOIN subscriptions sub ON sub.id = sa.subscription_id
       LEFT JOIN users u ON u.id = sub.user_id
       ORDER BY CAST(SUBSTRING(s.seat_identifier, 2) AS UNSIGNED), sa.shift`,
      [date, shift, shift]
    );
    const byId = new Map<number, {
      id: number;
      seat_identifier: string;
      seat_number: string;
      is_operational: number | boolean;
      allocations: Array<{
        id: number;
        user_id: number;
        user_name: string;
        user_email: string;
        shift: Shift;
        start_date: string;
        end_date: string;
      }>;
    }>();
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
        seat.allocations.push({
          id: row.allocation_id,
          user_id: row.user_id,
          user_name: row.user_name,
          user_email: row.user_email,
          shift: row.shift,
          start_date: row.start_date,
          end_date: row.end_date,
        });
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
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const { is_operational } = req.body;

    if (typeof is_operational !== 'boolean') {
      res.status(422).json({ error: 'is_operational (boolean) is required.' });
      return;
    }

    const [result] = await pool.query<any>(
      'UPDATE seats SET is_operational = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [is_operational ? 1 : 0, id]
    );

    if (result.affectedRows === 0) {
      res.status(404).json({ error: 'Seat not found.' });
      return;
    }

    res.json({ message: `Seat is now ${is_operational ? 'operational' : 'non-operational'}.` });
  } catch (err) {
    next(err);
  }
};
