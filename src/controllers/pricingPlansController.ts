// backend/src/controllers/pricingPlansController.ts
import { Request, Response, NextFunction } from "express";
import { z } from "zod";
import pool from "../db";
import { RowDataPacket, ResultSetHeader } from "mysql2/promise";
import { recordAuditLog } from "../services/auditService";

export const updatePricingPlanSchema = z.object({
  name: z.string().trim().min(1, "Name cannot be empty.").max(100).optional(),
  price: z
    .number()
    .finite("Price must be a valid finite number.")
    .positive("Price must be greater than 0.")
    .max(100_000, "Price exceeds maximum allowed value.")
    .optional(),
  start_time: z.string().trim().min(1).max(20).optional(),
  end_time: z.string().trim().min(1).max(20).optional(),
  is_active: z.boolean().optional(),
});

// List all active pricing plans
export const listPricingPlans = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT * FROM pricing_plans WHERE is_active = TRUE ORDER BY price ASC",
    );
    res.json({ plans: rows });
  } catch (err) {
    next(err);
  }
};

// Update a pricing plan (admin only) — S11: strict Zod validation
export const updatePricingPlan = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { id } = req.params;
    const parsed = updatePricingPlanSchema.safeParse(req.body ?? {});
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

    const { name, price, start_time, end_time, is_active } = parsed.data;
    const fields: string[] = [];
    const values: unknown[] = [];
    if (name !== undefined) {
      fields.push("name = ?");
      values.push(name);
    }
    if (price !== undefined) {
      fields.push("price = ?");
      values.push(Math.round(price * 100) / 100);
    }
    if (start_time !== undefined) {
      fields.push("start_time = ?");
      values.push(start_time);
    }
    if (end_time !== undefined) {
      fields.push("end_time = ?");
      values.push(end_time);
    }
    if (is_active !== undefined) {
      fields.push("is_active = ?");
      values.push(is_active ? 1 : 0);
    }
    if (!fields.length) {
      res.status(400).json({ error: "No fields to update." });
      return;
    }

    values.push(id);
    const [result] = await pool.query<ResultSetHeader>(
      `UPDATE pricing_plans SET ${fields.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      values,
    );
    if (result.affectedRows === 0) {
      res.status(404).json({ error: "Pricing plan not found." });
      return;
    }

    await recordAuditLog(pool, {
      actorId: req.user!.id,
      action: "pricing_plan.update",
      targetType: "pricing_plan",
      targetId: String(id),
      metadata: parsed.data,
    });

    res.json({ message: "Pricing plan updated." });
  } catch (err) {
    next(err);
  }
};
