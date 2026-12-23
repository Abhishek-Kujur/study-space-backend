import { Request, Response, NextFunction } from "express";
import { RowDataPacket, ResultSetHeader } from "mysql2/promise";
import pool from "../db";

// ─────────────────────────────────────────────────────────────
// POST /api/notices  — Manager/Admin
// Supports nullable target_user_id (NULL = broadcast to all)
// ─────────────────────────────────────────────────────────────
export const createNotice = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { title, content, target_user_id } = req.body;
    const createdBy = req.user!.id;

    if (!title || typeof title !== "string" || title.trim().length < 2) {
      res.status(422).json({ error: "title must be at least 2 characters." });
      return;
    }
    if (!content || typeof content !== "string" || content.trim().length < 2) {
      res.status(422).json({ error: "content must be at least 2 characters." });
      return;
    }

    // If target_user_id is provided, verify user exists
    if (target_user_id !== undefined && target_user_id !== null) {
      if (typeof target_user_id !== "number") {
        res
          .status(422)
          .json({ error: "target_user_id must be a number or null." });
        return;
      }
      const [userRows] = await pool.query<RowDataPacket[]>(
        "SELECT id FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1",
        [target_user_id],
      );
      if (!userRows.length) {
        res.status(404).json({ error: "Target user not found." });
        return;
      }
    }

    const [result] = await pool.query<ResultSetHeader>(
      `INSERT INTO notices (title, content, target_user_id, created_by)
       VALUES (?, ?, ?, ?)`,
      [title.trim(), content.trim(), target_user_id ?? null, createdBy],
    );

    res.status(201).json({
      message: "Notice published.",
      notice_id: result.insertId,
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// GET /api/notices  — Any authenticated user
// Returns global (target_user_id IS NULL) + notices tagged to req.user.id
// ─────────────────────────────────────────────────────────────
export const listNotices = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const userId = req.user!.id;
    const canViewAll =
      req.user!.role === "manager" || req.user!.role === "admin";

    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT n.id, n.title, n.content, n.target_user_id, n.created_by, n.created_at,
              u.name AS created_by_name
       FROM notices n
       JOIN users u ON u.id = n.created_by
       ${canViewAll ? "" : "WHERE n.target_user_id IS NULL OR n.target_user_id = ?"}
       ORDER BY n.created_at DESC`,
      canViewAll ? [] : [userId],
    );

    res.json({ notices: rows });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// DELETE /api/notices/:id  — Manager/Admin
// ─────────────────────────────────────────────────────────────
export const deleteNotice = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { id } = req.params;

    const [result] = await pool.query<any>("DELETE FROM notices WHERE id = ?", [
      id,
    ]);

    if (result.affectedRows === 0) {
      res.status(404).json({ error: "Notice not found." });
      return;
    }

    res.json({ message: "Notice deleted." });
  } catch (err) {
    next(err);
  }
};
