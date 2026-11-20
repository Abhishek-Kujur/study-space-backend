import { Request, Response, NextFunction } from 'express';
import pool from '../db';
import { PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { expandDateRange, isValidDate } from '../utils/dateHelpers';

async function getDailyRate(): Promise<number> {
  const [rows] = await pool.query<RowDataPacket[]>(
    "SELECT price FROM pricing_plans WHERE duration_type = 'daily' AND shift_type = 'full' LIMIT 1"
  );
  return rows.length ? Number(rows[0].price) : 180;
}

export const listClosures = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT id, DATE_FORMAT(closure_date, '%Y-%m-%d') AS closure_date, reason, created_by, created_at FROM library_closures ORDER BY library_closures.closure_date DESC"
    );
    res.json({ closures: rows });
  } catch (err) {
    next(err);
  }
};

export const createClosure = async (req: Request, res: Response, next: NextFunction) => {
  let conn: PoolConnection | undefined;
  try {
    const { closure_date, start_date, end_date, reason } = req.body;
    const startDate = start_date ?? closure_date;
    const endDate = end_date ?? closure_date ?? start_date;

    if (!isValidDate(startDate) || !isValidDate(endDate)) {
      res.status(422).json({ error: 'Provide a valid closure_date or valid start_date and end_date.' });
      return;
    }
    if (typeof reason !== 'string' || reason.trim().length < 2) {
      res.status(422).json({ error: 'reason must be at least 2 characters.' });
      return;
    }

    let closureDates: string[];
    try {
      closureDates = expandDateRange(startDate, endDate);
    } catch (err: any) {
      res.status(422).json({ error: err.message });
      return;
    }

    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [existing] = await conn.query<RowDataPacket[]>(
      "SELECT DATE_FORMAT(closure_date, '%Y-%m-%d') AS closure_date FROM library_closures WHERE closure_date IN (?) FOR UPDATE",
      [closureDates]
    );
    const existingDates = new Set(existing.map((row) => String(row.closure_date).slice(0, 10)));
    const newDates = closureDates.filter((date) => !existingDates.has(date));

    if (newDates.length === 0) {
      await conn.commit();
      res.status(200).json({
        message: 'All dates in this range are already marked as closed.',
        closure_ids: [],
        closures_created: 0,
        allocations_removed: 0,
      });
      return;
    }

    const createdBy = req.user!.id;
    const closureValues = newDates.map(() => '(?, ?, ?)').join(', ');
    const closureParams = newDates.flatMap((date) => [date, reason.trim(), createdBy]);
    await conn.query<ResultSetHeader>(
      `INSERT INTO library_closures (closure_date, reason, created_by) VALUES ${closureValues}`,
      closureParams
    );

    const [closureRows] = await conn.query<RowDataPacket[]>(
      'SELECT id, closure_date FROM library_closures WHERE closure_date IN (?)',
      [newDates]
    );
    const closureIds = closureRows.map((row) => row.id as number);

    const [allocRows] = await conn.query<RowDataPacket[]>(
      `SELECT sa.id AS allocation_id, DATE_FORMAT(sa.allocation_date, '%Y-%m-%d') AS allocation_date,
              sub.user_id, sa.seat_id, sa.shift
       FROM seat_allocations sa
       JOIN subscriptions sub ON sa.subscription_id = sub.id
       WHERE sa.allocation_date IN (?)
       FOR UPDATE`,
      [newDates]
    );

    const dailyRate = await getDailyRate();
    for (const row of allocRows) {
      const creditAmount = row.shift === 'full' ? dailyRate : dailyRate / 2;
      await conn.query(
        'UPDATE users SET credit_balance = credit_balance + ? WHERE id = ?',
        [creditAmount, row.user_id]
      );
      await conn.query(
        `INSERT INTO wallet_transactions (user_id, amount, type, status, description)
         VALUES (?, ?, 'closure_credit', 'completed', ?)`,
        [row.user_id, creditAmount, `Credit for library closure on ${row.allocation_date} (${row.shift} shift)`]
      );
    }

    if (allocRows.length) {
      await conn.query(
        'DELETE FROM seat_allocations WHERE id IN (?)',
        [allocRows.map((row) => row.allocation_id)]
      );
    }

    await conn.commit();
    res.status(201).json({
      message: 'Closure dates created and affected users credited.',
      closure_id: closureIds.length === 1 ? closureIds[0] : undefined,
      closure_ids: closureIds,
      closures_created: closureIds.length,
      allocations_removed: allocRows.length,
    });
  } catch (err) {
    if (conn) await conn.rollback();
    next(err);
  } finally {
    conn?.release();
  }
};
