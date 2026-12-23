import { Request, Response, NextFunction } from "express";
import { RowDataPacket, ResultSetHeader } from "mysql2/promise";
import pool from "../db";

// ─────────────────────────────────────────────────────────────
// POST /api/maintenance  — Student only
// ─────────────────────────────────────────────────────────────
export const createMaintenanceRequest = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { seat_id, issue_description } = req.body;
    const userId = req.user!.id;

    if (!seat_id || typeof seat_id !== "number") {
      res.status(422).json({ error: "seat_id (number) is required." });
      return;
    }
    if (
      !issue_description ||
      typeof issue_description !== "string" ||
      issue_description.trim().length < 5
    ) {
      res
        .status(422)
        .json({ error: "issue_description must be at least 5 characters." });
      return;
    }

    // Verify seat exists
    const [seatRows] = await pool.query<RowDataPacket[]>(
      "SELECT id FROM seats WHERE id = ? LIMIT 1",
      [seat_id],
    );
    if (!seatRows.length) {
      res.status(404).json({ error: "Seat not found." });
      return;
    }

    const [result] = await pool.query<ResultSetHeader>(
      `INSERT INTO maintenance_requests (seat_id, user_id, issue_description)
       VALUES (?, ?, ?)`,
      [seat_id, userId, issue_description.trim()],
    );

    res.status(201).json({
      message: "Maintenance request submitted.",
      request_id: result.insertId,
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// GET /api/maintenance  — Manager/Admin
// ─────────────────────────────────────────────────────────────
export const listMaintenanceRequests = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const statusFilter = req.query.status as string | undefined;
    let query = `
      SELECT mr.id, mr.seat_id, mr.user_id, mr.issue_description, mr.status, mr.created_at,
             s.seat_identifier, u.name AS user_name, u.email AS user_email
      FROM maintenance_requests mr
      JOIN seats s ON s.id = mr.seat_id
      JOIN users u ON u.id = mr.user_id
    `;
    const params: any[] = [];

    if (statusFilter && ["open", "resolved"].includes(statusFilter)) {
      query += " WHERE mr.status = ?";
      params.push(statusFilter);
    }

    query += " ORDER BY mr.created_at DESC";

    const [rows] = await pool.query<RowDataPacket[]>(query, params);
    res.json({ maintenance_requests: rows });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// PATCH /api/maintenance/:id/resolve  — Manager/Admin
// ─────────────────────────────────────────────────────────────
export const resolveMaintenanceRequest = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { id } = req.params;

    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT id, status FROM maintenance_requests WHERE id = ? LIMIT 1",
      [id],
    );
    if (!rows.length) {
      res.status(404).json({ error: "Maintenance request not found." });
      return;
    }
    if ((rows[0] as any).status === "resolved") {
      res.status(400).json({ error: "Request is already resolved." });
      return;
    }

    await pool.query(
      "UPDATE maintenance_requests SET status = 'resolved' WHERE id = ?",
      [id],
    );

    res.json({ message: "Maintenance request resolved." });
  } catch (err) {
    next(err);
  }
};
