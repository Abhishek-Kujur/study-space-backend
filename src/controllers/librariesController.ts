import { Request, Response, NextFunction } from "express";
import { z } from "zod";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import pool from "../db";
import { recordAuditLog } from "../services/auditService";

export const createLibrarySchema = z.object({
  name: z.string().trim().min(2).max(150),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(
      /^[a-z0-9][a-z0-9-]{1,98}[a-z0-9]$/,
      "Slug must be lowercase letters, numbers, and hyphens.",
    ),
  city: z.string().trim().max(100).optional(),
});

export const listLibraries = async (
  _req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT id, name, slug, city, is_active, created_at FROM libraries WHERE is_active = TRUE ORDER BY id ASC",
    );
    res.json({ libraries: rows });
  } catch (err) {
    next(err);
  }
};

export const createLibrary = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const parsed = createLibrarySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(422).json({
        error: "Validation failed.",
        details: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
      return;
    }

    const { name, slug, city } = parsed.data;
    const [existing] = await pool.query<RowDataPacket[]>(
      "SELECT id FROM libraries WHERE slug = ? LIMIT 1",
      [slug],
    );
    if (existing.length > 0) {
      res
        .status(409)
        .json({ error: "A library with this slug already exists." });
      return;
    }

    const [result] = await pool.query<ResultSetHeader>(
      "INSERT INTO libraries (name, slug, city, is_active) VALUES (?, ?, ?, TRUE)",
      [name, slug, city ?? null],
    );

    await recordAuditLog(pool, {
      actorId: req.user!.id,
      action: "library.create",
      targetType: "library",
      targetId: result.insertId,
      metadata: { name, slug, city: city ?? null },
    });

    res.status(201).json({
      message: "Library created.",
      library: {
        id: result.insertId,
        name,
        slug,
        city: city ?? null,
        is_active: true,
      },
    });
  } catch (err) {
    next(err);
  }
};
