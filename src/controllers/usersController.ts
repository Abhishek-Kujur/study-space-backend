// backend/src/controllers/usersController.ts
import { Request, Response, NextFunction } from 'express';
import pool from '../db';
import { RowDataPacket } from 'mysql2/promise';

// GET /api/users — Admin: list all users (excluding soft-deleted)
export const listUsers = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { role, status } = req.query;
    const filters: string[] = ['deleted_at IS NULL'];
    const params: any[] = [];

    if (role === 'staff') {
      filters.push("role IN ('manager', 'admin')");
    } else if (role && ['student', 'manager', 'admin'].includes(role as string)) {
      filters.push('role = ?');
      params.push(role);
    }
    if (status && ['active', 'inactive', 'blacklisted'].includes(status as string)) {
      filters.push('status = ?');
      params.push(status);
    }

    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, name, email, role, status, credit_balance, created_at, updated_at
       FROM users WHERE ${filters.join(' AND ')}
       ORDER BY created_at DESC`,
      params
    );
    res.json({ users: rows });
  } catch (err) {
    next(err);
  }
};

// GET /api/users/:id — Admin: view a single user
export const getUser = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT id, name, email, role, status, credit_balance, created_at, updated_at FROM users WHERE id = ? AND deleted_at IS NULL',
      [id]
    );
    if (!rows.length) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }
    res.json({ user: rows[0] });
  } catch (err) {
    next(err);
  }
};

// PATCH /api/users/:id/status — Blacklist / Un-blacklist / activate / deactivate
// RBAC per specs.md Section 2:
//   Manager: can blacklist students only (NOT un-blacklist, NOT staff)
//   Admin:   can blacklist/un-blacklist anyone, activate/deactivate anyone
export const updateUserStatus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const callerRole = req.user!.role;
    const callerId = req.user!.id;
    const allowed = ['active', 'inactive', 'blacklisted'];

    if (!status || !allowed.includes(status)) {
      res.status(400).json({ error: `status must be one of: ${allowed.join(', ')}.` });
      return;
    }

    // Prevent self-action
    if (Number(id) === callerId) {
      res.status(400).json({ error: 'Cannot change your own status.' });
      return;
    }

    // Look up the target user
    const [targetRows] = await pool.query<RowDataPacket[]>(
      'SELECT id, role, status FROM users WHERE id = ? AND deleted_at IS NULL',
      [id]
    );
    if (!targetRows.length) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }
    const target = targetRows[0] as any;

    // Manager restrictions
    if (callerRole === 'manager') {
      // Managers can only blacklist students
      if (target.role !== 'student') {
        res.status(403).json({ error: 'Managers can only manage student accounts.' });
        return;
      }
      if (status !== 'blacklisted') {
        res.status(403).json({ error: 'Managers can only blacklist students. Un-blacklisting requires admin.' });
        return;
      }
    }

    await pool.query(
      'UPDATE users SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [status, id]
    );
    res.json({ message: `User status updated to '${status}'.` });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/users/:id — Admin only: soft-delete
export const softDeleteUser = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    if (Number(id) === req.user!.id) {
      res.status(400).json({ error: 'Cannot delete yourself.' });
      return;
    }

    const [result] = await pool.query<any>(
      'UPDATE users SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL',
      [id]
    );
    if (result.affectedRows === 0) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }
    res.json({ message: 'User soft-deleted.' });
  } catch (err) {
    next(err);
  }
};

// GET /api/users/:id/history — Manager/Admin: user booking history
export const getUserHistory = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT sub.id, sub.start_date, sub.end_date, sub.shift, sub.payment_status,
              sub.amount_paid, sub.created_at,
              s.seat_identifier, pp.name AS plan_name, pp.price
       FROM subscriptions sub
       JOIN seats s ON s.id = sub.seat_id
       JOIN pricing_plans pp ON pp.id = sub.pricing_plan_id
       WHERE sub.user_id = ?
       ORDER BY sub.created_at DESC`,
      [id]
    );
    res.json({ bookings: rows });
  } catch (err) {
    next(err);
  }
};
