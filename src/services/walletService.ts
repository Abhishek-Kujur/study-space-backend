import type {
  PoolConnection,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise";

/**
 * A6: Decoupled wallet operations invoked inside an active `withTransaction()` block.
 */
export async function lockUserWalletBalance(
  conn: PoolConnection,
  userId: number,
): Promise<number | null> {
  const [rows] = await conn.query<RowDataPacket[]>(
    "SELECT credit_balance FROM users WHERE id = ? AND deleted_at IS NULL FOR UPDATE",
    [userId],
  );
  if (!rows.length) return null;
  return Number(rows[0].credit_balance);
}

export async function deductWalletCreditForBooking(
  conn: PoolConnection,
  userId: number,
  amount: number,
  description = "Wallet credit applied to booking",
): Promise<boolean> {
  const rounded = Math.round(amount * 100) / 100;
  if (rounded <= 0) return true;

  const [res] = await conn.query<ResultSetHeader>(
    "UPDATE users SET credit_balance = credit_balance - ? WHERE id = ? AND credit_balance >= ?",
    [rounded, userId, rounded],
  );
  if (res.affectedRows === 0) return false;

  await conn.query<ResultSetHeader>(
    `INSERT INTO wallet_transactions (user_id, amount, type, status, description)
     VALUES (?, ?, 'booking_deduction', 'completed', ?)`,
    [userId, rounded, description],
  );
  return true;
}

export async function creditWallet(
  conn: PoolConnection,
  userId: number,
  amount: number,
  description: string,
  sourceClosureId: number | null = null,
): Promise<void> {
  const rounded = Math.round(amount * 100) / 100;
  if (rounded <= 0) return;

  await conn.query(
    "UPDATE users SET credit_balance = credit_balance + ? WHERE id = ?",
    [rounded, userId],
  );
  await conn.query<ResultSetHeader>(
    `INSERT INTO wallet_transactions (user_id, amount, type, status, description, source_closure_id)
     VALUES (?, ?, 'closure_credit', 'completed', ?, ?)`,
    [userId, rounded, description, sourceClosureId],
  );
}
