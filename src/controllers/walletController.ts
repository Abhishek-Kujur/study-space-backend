// backend/src/controllers/walletController.ts
import { Request, Response, NextFunction } from 'express';
import pool from '../db';
import { RowDataPacket, ResultSetHeader } from 'mysql2/promise';

// Full wallet ledger for the signed-in student.
export const getMyWallet = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.id;
    const [[userRows], [transactions]] = await Promise.all([
      pool.query<RowDataPacket[]>(
        'SELECT credit_balance FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1',
        [userId]
      ),
      pool.query<RowDataPacket[]>(
        `SELECT id, amount, type, status, description, created_at
         FROM wallet_transactions WHERE user_id = ? ORDER BY created_at DESC, id DESC`,
        [userId]
      ),
    ]);

    if (!userRows.length) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }
    res.json({ credit_balance: userRows[0].credit_balance, transactions });
  } catch (err) {
    next(err);
  }
};

// Get current user's wallet balance (credit_balance field)
export const getBalance = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.id;
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT credit_balance FROM users WHERE id = ? AND deleted_at IS NULL',
      [userId]
    );
    if (!rows.length) return res.status(404).json({ error: 'User not found.' });
    res.json({ credit_balance: (rows[0] as any).credit_balance });
  } catch (err) {
    next(err);
  }
};

// Request a payout (redeem credits)
export const redeem = async (req: Request, res: Response, next: NextFunction) => {
  const conn = await pool.getConnection();
  try {
    const userId = req.user!.id;
    const { amount } = req.body;
    if (!amount || isNaN(Number(amount)) || Number(amount) <= 0) {
      conn.release();
      return res.status(422).json({ error: 'Valid amount is required.' });
    }
    const amt = Number(amount);
    // Check balance
    const [balRows] = await conn.query<RowDataPacket[]>(
      'SELECT credit_balance FROM users WHERE id = ? FOR UPDATE',
      [userId]
    );
    const balance = Number((balRows[0] as any).credit_balance);
    if (amt > balance) {
      conn.release();
      return res.status(400).json({ error: 'Insufficient credit balance.' });
    }
    await conn.beginTransaction();
    // Deduct balance
    await conn.query(
      'UPDATE users SET credit_balance = credit_balance - ? WHERE id = ?',
      [amt, userId]
    );
    // Insert pending payout transaction
    const [txRes] = await conn.query<ResultSetHeader>(
      `INSERT INTO wallet_transactions (user_id, amount, type, status, description)
       VALUES (?, ?, 'refund_payout', 'pending_payout', ?)`,
      [userId, amt, `Payout request of ${amt}`]
    );
    await conn.commit();
    res.status(201).json({ message: 'Payout requested.', transaction_id: txRes.insertId });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
};

// List user's payout transactions
export const listPayouts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.id;
    const isStaff = req.user!.role === 'manager' || req.user!.role === 'admin';
    const [rows] = await pool.query<RowDataPacket[]>(
      isStaff
        ? `SELECT wt.id, wt.user_id, u.name AS user_name, u.email AS user_email,
                  wt.amount, wt.status, wt.description, wt.created_at
           FROM wallet_transactions wt JOIN users u ON u.id = wt.user_id
           WHERE wt.type = 'refund_payout' AND wt.status = 'pending_payout'
           ORDER BY wt.created_at ASC, wt.id ASC`
        : `SELECT id, amount, status, description, created_at
           FROM wallet_transactions
           WHERE user_id = ? AND type = 'refund_payout'
           ORDER BY created_at DESC, id DESC`,
      isStaff ? [] : [userId]
    );
    res.json({ payouts: rows });
  } catch (err) {
    next(err);
  }
};

// Admin/Manager can update payout status (e.g., mark completed or rejected)
export const updatePayoutStatus = async (req: Request, res: Response, next: NextFunction) => {
  const conn = await pool.getConnection();
  try {
    const { id } = req.params; // transaction id
    const { status } = req.body;
    const allowed = ['completed', 'rejected'];
    if (!allowed.includes(status)) {
      conn.release();
      return res.status(400).json({ error: 'Invalid status.' });
    }
    await conn.beginTransaction();
    // Fetch transaction
    const [txRows] = await conn.query<RowDataPacket[]>(
      'SELECT user_id, amount, status FROM wallet_transactions WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!txRows.length) {
      await conn.rollback();
      conn.release();
      return res.status(404).json({ error: 'Transaction not found.' });
    }
    const tx = txRows[0] as any;
    if (tx.status !== 'pending_payout') {
      await conn.rollback();
      conn.release();
      return res.status(400).json({ error: 'Only pending payouts can be updated.' });
    }
    // If rejected, refund the amount to user balance
    if (status === 'rejected') {
      await conn.query(
        'UPDATE users SET credit_balance = credit_balance + ? WHERE id = ?',
        [tx.amount, tx.user_id]
      );
    }
    // Update transaction status
    await conn.query(
      'UPDATE wallet_transactions SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [status, id]
    );
    await conn.commit();
    res.json({ message: `Payout ${status}.` });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
};
