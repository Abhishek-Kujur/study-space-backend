import type { PoolConnection } from "mysql2/promise";
import pool from "../db";

/**
 * Runs a callback inside a single MySQL transaction with guaranteed
 * rollback on failure and exactly one connection release.
 */
export async function withTransaction<T>(
  fn: (conn: PoolConnection) => Promise<T>,
): Promise<T> {
  const conn = await pool.getConnection();
  let committed = false;
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    committed = true;
    return result;
  } catch (err) {
    if (!committed) {
      try {
        await conn.rollback();
      } catch {
        // Preserve the original error if rollback also fails
      }
    }
    throw err;
  } finally {
    conn.release();
  }
}
