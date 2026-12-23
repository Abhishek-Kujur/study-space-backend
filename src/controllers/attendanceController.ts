import { Request, Response, NextFunction } from "express";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import pool from "../db";
import { isValidDate, todayIST } from "../utils/dateHelpers";

/**
 * UX4: POST /api/attendance/check-in — Supports both student self check-in
 * and staff desk check-in (manager/admin specifies user_id).
 */
export const checkIn = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const actor = req.user!;
    const isStaff = actor.role === "manager" || actor.role === "admin";
    const targetUserId =
      isStaff && req.body?.user_id ? Number(req.body.user_id) : actor.id;

    if (!Number.isSafeInteger(targetUserId) || targetUserId < 1) {
      res.status(422).json({ error: "Valid user_id is required." });
      return;
    }

    // Reject duplicate open check-in session
    const [openRows] = await pool.query<RowDataPacket[]>(
      "SELECT id, check_in_at FROM attendance_logs WHERE user_id = ? AND check_out_at IS NULL LIMIT 1",
      [targetUserId],
    );
    if (openRows.length > 0) {
      res.status(409).json({
        error: "Student is already checked in.",
        attendance_id: openRows[0].id,
      });
      return;
    }

    const today = todayIST();
    const [[activeSub]] = await pool.query<RowDataPacket[]>(
      `SELECT id, seat_id, library_id FROM subscriptions
       WHERE user_id = ? AND payment_status = 'completed'
         AND start_date <= ? AND end_date >= ?
       ORDER BY id DESC LIMIT 1`,
      [targetUserId, today, today],
    );

    if (!activeSub) {
      res.status(403).json({ error: "No active paid booking covers today." });
      return;
    }

    const method =
      isStaff && targetUserId !== actor.id ? "staff_desk" : "student_self";
    const [insertRes] = await pool.query<ResultSetHeader>(
      `INSERT INTO attendance_logs (library_id, user_id, subscription_id, seat_id, recorded_by, method)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        activeSub.library_id ?? 1,
        targetUserId,
        activeSub.id,
        activeSub.seat_id,
        actor.id,
        method,
      ],
    );

    res.status(201).json({
      message: "Checked in successfully.",
      attendance_id: insertRes.insertId,
      method,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * UX4: POST /api/attendance/check-out — Closes active open check-in session.
 */
export const checkOut = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const actor = req.user!;
    const isStaff = actor.role === "manager" || actor.role === "admin";
    const targetUserId =
      isStaff && req.body?.user_id ? Number(req.body.user_id) : actor.id;

    if (!Number.isSafeInteger(targetUserId) || targetUserId < 1) {
      res.status(422).json({ error: "Valid user_id is required." });
      return;
    }

    const [updateRes] = await pool.query<ResultSetHeader>(
      `UPDATE attendance_logs
       SET check_out_at = NOW()
       WHERE user_id = ? AND check_out_at IS NULL
       ORDER BY check_in_at DESC LIMIT 1`,
      [targetUserId],
    );

    if (updateRes.affectedRows === 0) {
      res.status(404).json({ error: "No open check-in session found." });
      return;
    }

    res.status(200).json({ message: "Checked out successfully." });
  } catch (err) {
    next(err);
  }
};

export const getMyAttendance = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const page = Math.max(
      1,
      Number.parseInt(String(req.query.page ?? 1), 10) || 1,
    );
    const limit = Math.min(
      100,
      Math.max(1, Number.parseInt(String(req.query.limit ?? 30), 10) || 30),
    );
    const offset = (page - 1) * limit;

    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, seat_id, subscription_id, check_in_at, check_out_at, method
       FROM attendance_logs
       WHERE user_id = ?
       ORDER BY check_in_at DESC
       LIMIT ? OFFSET ?`,
      [req.user!.id, limit, offset],
    );
    res.json({ attendance: rows, page, limit });
  } catch (err) {
    next(err);
  }
};

export const listAttendance = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const rawDate =
      typeof req.query.date === "string" ? req.query.date.trim() : todayIST();
    if (!isValidDate(rawDate)) {
      res.status(422).json({ error: "date must be a valid YYYY-MM-DD date." });
      return;
    }

    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT a.id, a.user_id, u.name AS user_name, a.seat_id, a.check_in_at, a.check_out_at, a.method
       FROM attendance_logs a
       JOIN users u ON u.id = a.user_id
       WHERE DATE(a.check_in_at) = ?
       ORDER BY a.check_in_at DESC`,
      [rawDate],
    );
    res.json({ date: rawDate, attendance: rows });
  } catch (err) {
    next(err);
  }
};
