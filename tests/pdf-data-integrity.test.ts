import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import app from "../src/index";
import pool from "../src/db";

const shouldRunLive = process.env.RUN_LIVE_DB_TESTS === "true";

function signAdminJwt(id: number, email: string): string {
  return jwt.sign(
    { id, email, role: "admin", token_version: 0 },
    process.env.JWT_SECRET || "ci-test-jwt-secret-key-do-not-use-in-prod",
    { expiresIn: "7d" },
  );
}

describe("PDF Re-Verification — Data Integrity, Pagination & Schema (Live MySQL)", () => {
  const runId = `pdfdb_${Date.now()}`;
  const createdUserIds: number[] = [];
  const createdSeatIds: number[] = [];
  const createdSubIds: number[] = [];
  let adminToken = "";
  let userId = 0;
  let seatId = 0;
  let planId = 0;

  beforeAll(async () => {
    if (!shouldRunLive) return;
    const hash = await bcrypt.hash("TestPass123!", 10);
    const [aRes] = await pool.query<ResultSetHeader>(
      `INSERT INTO users (name, email, password_hash, role, status, consent_accepted_at)
       VALUES ('Integrity Admin', ?, ?, 'admin', 'active', NOW())`,
      [`${runId}_admin@test.local`, hash],
    );
    createdUserIds.push(aRes.insertId);
    adminToken = signAdminJwt(aRes.insertId, `${runId}_admin@test.local`);

    const [uRes] = await pool.query<ResultSetHeader>(
      `INSERT INTO users (name, email, password_hash, role, status, credit_balance, consent_accepted_at)
       VALUES ('Integrity Student', ?, ?, 'student', 'active', 100, NOW())`,
      [`${runId}_stu@test.local`, hash],
    );
    userId = uRes.insertId;
    createdUserIds.push(userId);

    const [sRes] = await pool.query<ResultSetHeader>(
      `INSERT INTO seats (seat_identifier, is_operational) VALUES (?, TRUE)`,
      [`I-${runId.slice(-6)}`],
    );
    seatId = sRes.insertId;
    createdSeatIds.push(seatId);

    const [plans] = await pool.query<RowDataPacket[]>(
      `SELECT id FROM pricing_plans WHERE is_active = TRUE LIMIT 1`,
    );
    planId = Number(plans[0].id);
  });

  afterAll(async () => {
    if (!shouldRunLive) return;
    if (createdSubIds.length > 0) {
      await pool.query(
        `DELETE FROM seat_slot_allocations WHERE subscription_id IN (?)`,
        [createdSubIds],
      );
      await pool.query(`DELETE FROM subscriptions WHERE id IN (?)`, [
        createdSubIds,
      ]);
    }
    if (createdSeatIds.length > 0) {
      await pool.query(`DELETE FROM seats WHERE id IN (?)`, [createdSeatIds]);
    }
    if (createdUserIds.length > 0) {
      await pool.query(`DELETE FROM users WHERE id IN (?)`, [createdUserIds]);
    }
  });

  // D1: wallet_transactions.updated_at exists on fresh DB
  it.skipIf(!shouldRunLive)(
    "D1: wallet_transactions has updated_at column",
    async () => {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'wallet_transactions' AND COLUMN_NAME = 'updated_at'`,
      );
      expect(rows).toHaveLength(1);
    },
  );

  // D2: schema_migrations table tracks applied versions
  it.skipIf(!shouldRunLive)(
    "D2: schema_migrations records all versioned migrations",
    async () => {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT version FROM schema_migrations ORDER BY version ASC`,
      );
      expect(rows.length).toBeGreaterThanOrEqual(4);
    },
  );

  // D3: MySQL CHECK constraints reject negative credit_balance, price, amount_paid
  it.skipIf(!shouldRunLive)(
    "D3: DB CHECK constraints reject negative credit_balance, price, and amount_paid",
    async () => {
      await expect(
        pool.query("UPDATE users SET credit_balance = -1 WHERE id = ?", [
          userId,
        ]),
      ).rejects.toThrow();

      await expect(
        pool.query("UPDATE pricing_plans SET price = -10 WHERE id = ?", [
          planId,
        ]),
      ).rejects.toThrow();

      await expect(
        pool.query(
          `INSERT INTO subscriptions (user_id, pricing_plan_id, start_date, end_date, shift, amount_paid, payment_status)
           VALUES (?, ?, '2027-01-10', '2027-01-10', 'full', -50, 'pending')`,
          [userId, planId],
        ),
      ).rejects.toThrow();
    },
  );

  // D4: seat_slot_allocations unique key blocks overlapping full vs half-day allocation at DB level
  it.skipIf(!shouldRunLive)(
    "D4: seat_slot_allocations unique index rejects overlapping first_half slot on same seat/date",
    async () => {
      const [subA] = await pool.query<ResultSetHeader>(
        `INSERT INTO subscriptions (user_id, seat_id, pricing_plan_id, start_date, end_date, shift, amount_paid, payment_status)
         VALUES (?, ?, ?, '2027-02-01', '2027-02-01', 'full', 100, 'pending')`,
        [userId, seatId, planId],
      );
      createdSubIds.push(subA.insertId);

      // Full-day occupies both first_half and second_half sub-slots
      await pool.query(
        `INSERT INTO seat_slot_allocations (seat_id, allocation_date, sub_slot, subscription_id)
         VALUES (?, '2027-02-01', 'first_half', ?), (?, '2027-02-01', 'second_half', ?)`,
        [seatId, subA.insertId, seatId, subA.insertId],
      );

      // Attempting a second first_half on the same seat/date must fail with duplicate key
      const [subB] = await pool.query<ResultSetHeader>(
        `INSERT INTO subscriptions (user_id, seat_id, pricing_plan_id, start_date, end_date, shift, amount_paid, payment_status)
         VALUES (?, ?, ?, '2027-02-01', '2027-02-01', 'first_half', 60, 'pending')`,
        [userId, seatId, planId],
      );
      createdSubIds.push(subB.insertId);

      await expect(
        pool.query(
          `INSERT INTO seat_slot_allocations (seat_id, allocation_date, sub_slot, subscription_id)
           VALUES (?, '2027-02-01', 'first_half', ?)`,
          [seatId, subB.insertId],
        ),
      ).rejects.toThrow();
    },
  );

  // P2: Manager bookings list is paginated
  it.skipIf(!shouldRunLive)(
    "P2: GET /api/bookings?page=1&limit=5 returns bounded paginated response with metadata",
    async () => {
      const res = await request(app)
        .get("/api/bookings?page=1&limit=5")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(res.status).toBe(200);
      expect(res.body.pagination).toBeDefined();
      expect(Array.isArray(res.body.bookings)).toBe(true);
      expect(res.body.bookings.length).toBeLessThanOrEqual(5);
    },
  );

  // P4: Multi-tenant schema check
  it.skipIf(!shouldRunLive)(
    "P4: libraries table and library_id column exist",
    async () => {
      const [tables] = await pool.query<RowDataPacket[]>(
        `SELECT TABLE_NAME FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'libraries'`,
      );
      expect(tables).toHaveLength(1);

      const [cols] = await pool.query<RowDataPacket[]>(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seats' AND COLUMN_NAME = 'library_id'`,
      );
      expect(cols).toHaveLength(1);
    },
  );
});
