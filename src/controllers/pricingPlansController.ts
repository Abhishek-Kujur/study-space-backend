// backend/src/controllers/pricingPlansController.ts
import { Request, Response, NextFunction } from 'express';
import pool from '../db';
import { RowDataPacket } from 'mysql2/promise';

// List all active pricing plans
export const listPricingPlans = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM pricing_plans WHERE is_active = TRUE ORDER BY price ASC');
    res.json({ plans: rows });
  } catch (err) {
    next(err);
  }
};

// Update a pricing plan (admin only)
export const updatePricingPlan = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { name, price, start_time, end_time, is_active } = req.body;
    const fields: string[] = [];
    const values: any[] = [];
    if (name !== undefined) { fields.push('name = ?'); values.push(name); }
    if (price !== undefined) { fields.push('price = ?'); values.push(price); }
    if (start_time !== undefined) { fields.push('start_time = ?'); values.push(start_time); }
    if (end_time !== undefined) { fields.push('end_time = ?'); values.push(end_time); }
    if (is_active !== undefined) { fields.push('is_active = ?'); values.push(is_active ? 1 : 0); }
    if (!fields.length) return res.status(400).json({ error: 'No fields to update.' });
    values.push(id);
    const [result] = await pool.query(
      `UPDATE pricing_plans SET ${fields.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      values
    );
    // @ts-ignore ResultSetHeader
    if ((result as any).affectedRows === 0) return res.status(404).json({ error: 'Pricing plan not found.' });
    res.json({ message: 'Pricing plan updated.' });
  } catch (err) {
    next(err);
  }
};
