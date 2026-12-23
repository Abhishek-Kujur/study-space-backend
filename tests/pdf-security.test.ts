import crypto from "crypto";
import fs from "fs";
import path from "path";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import app from "../src/index";
import pool from "../src/db";
import { computeClosureCreditAmount } from "../src/controllers/closuresController";

const shouldRunLive = process.env.RUN_LIVE_DB_TESTS === "true";

/** Helper to sign a valid JWT for an existing user row. */
function signTestJwt(user: {
  id: number;
  email: string;
  role: "student" | "manager" | "admin";
  token_version?: number;
}): string {
  return jwt.sign(
    {
      id: user.id,
      email: user.email,
      role: user.role,
      token_version: user.token_version ?? 0,
    },
    process.env.JWT_SECRET || "ci-test-jwt-secret-key-do-not-use-in-prod",
    { expiresIn: "7d" },
  );
}

/** Future date helper (YYYY-MM-DD, N days ahead of today). */
function futureDate(daysAhead: number): string {
  const d = new Date(Date.now() + daysAhead * 86_400_000);
  return d.toISOString().slice(0, 10);
}

describe("PDF Re-Verification — Security & Robustness (No DB required)", () => {
  // S9: Security headers and disabled X-Powered-By
  it("S9: sets CSP, nosniff, X-Frame-Options: DENY and removes X-Powered-By", async () => {
    const res = await request(app).get("/api/health");
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["content-security-policy"]).toBeDefined();
    expect(String(res.headers["content-security-policy"])).toContain(
      "default-src 'none'",
    );
  });

  // S8: db.ts enforces TLS certificate verification when DB_SSL=true
  it("S8: enables strict TLS (rejectUnauthorized: true) when DB_SSL=true", async () => {
    const orig = process.env.DB_SSL;
    try {
      process.env.DB_SSL = "true";
      vi.resetModules();
      const dbMod = await import("../src/db");
      expect(dbMod.databaseOptions.ssl).toBeDefined();
      expect(dbMod.databaseOptions.ssl?.rejectUnauthorized).toBe(true);
    } finally {
      if (orig === undefined) delete process.env.DB_SSL;
      else process.env.DB_SSL = orig;
      vi.resetModules();
    }
  });

  // S12: Internal /docs no longer shipped in frontend app routes
  it("S12: removes public /docs route from study-space-frontend/src/app", () => {
    const docsDir = path.resolve(
      __dirname,
      "../../study-space-frontend/src/app/docs",
    );
    expect(fs.existsSync(docsDir)).toBe(false);
  });

  // Baseline pen-test: alg: none JWT rejected
  it("Baseline: rejects unsigned alg:none JWT tokens with 401", async () => {
    const header = Buffer.from(
      JSON.stringify({ alg: "none", typ: "JWT" }),
    ).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({
        id: 1,
        email: "admin@library.com",
        role: "admin",
        token_version: 0,
      }),
    ).toString("base64url");
    const forgedToken = `${header}.${payload}.`;
    const res = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${forgedToken}`);
    expect(res.status).toBe(401);
  });

  // Backend robustness (PDF p.5): Malformed JSON must NOT return 500
  it("Robustness: returns 400 (not 500) on malformed JSON body", async () => {
    const res = await request(app)
      .post("/api/auth/login")
      .set("Content-Type", "application/json")
      .send('{"email": "bad-json');
    expect(res.status).toBe(400);
  });

  // Backend robustness (PDF p.5): Oversized body must NOT return 500
  it("Robustness: returns 413 (not 500) on oversized JSON body", async () => {
    const huge = "x".repeat(200_000);
    const res = await request(app)
      .post("/api/auth/login")
      .set("Content-Type", "application/json")
      .send({ email: "a@b.com", password: huge });
    expect(res.status).toBe(413);
  });

  // E4: /api/health returns 503 when database check fails
  it("E4: GET /api/health returns 503 when DB query fails", async () => {
    const spy = vi
      .spyOn(pool, "query")
      .mockRejectedValueOnce(new Error("DB down"));
    try {
      const res = await request(app).get("/api/health");
      expect(res.status).toBe(503);
      expect(res.body.db).toBe("disconnected");
    } finally {
      spy.mockRestore();
    }
  });

  // S2: Closure daily credit calculation helper check
  it("S2: monthly half-day plan (1800) computes ₹60/day credit, not ₹90", () => {
    expect(computeClosureCreditAmount(1800, "monthly")).toBe(60);
  });
});

describe("PDF Re-Verification — Security Exploits & RBAC (Live MySQL)", () => {
  const runId = `pdfsec_${Date.now()}`;
  const createdUserIds: number[] = [];
  const createdSeatIds: number[] = [];
  const createdClosureIds: number[] = [];
  const createdSubIds: number[] = [];

  let studentAId = 0;
  let studentBId = 0;
  let managerAId = 0;
  let managerBId = 0;
  let adminId = 0;

  let studentAToken = "";
  let studentBToken = "";
  let managerAToken = "";
  let managerBToken = "";
  let adminToken = "";

  let planId = 0;
  let raceSeatId = 0;
  let piiSeatId = 0;

  beforeAll(async () => {
    if (!shouldRunLive) return;

    const hash = await bcrypt.hash("TestPass123!", 10);
    const insertUser = async (
      name: string,
      email: string,
      role: "student" | "manager" | "admin",
      balance = 0,
    ) => {
      const [res] = await pool.query<ResultSetHeader>(
        `INSERT INTO users (name, email, password_hash, role, status, credit_balance, consent_accepted_at)
         VALUES (?, ?, ?, ?, 'active', ?, NOW())`,
        [name, email, hash, role, balance],
      );
      createdUserIds.push(res.insertId);
      return res.insertId;
    };

    studentAId = await insertUser(
      "Student Alpha",
      `${runId}_sa@test.local`,
      "student",
      900,
    );
    studentBId = await insertUser(
      "Student Beta",
      `${runId}_sb@test.local`,
      "student",
      0,
    );
    managerAId = await insertUser(
      "Manager One",
      `${runId}_ma@test.local`,
      "manager",
      0,
    );
    managerBId = await insertUser(
      "Manager Two",
      `${runId}_mb@test.local`,
      "manager",
      0,
    );
    adminId = await insertUser(
      "Test Admin",
      `${runId}_ad@test.local`,
      "admin",
      0,
    );

    studentAToken = signTestJwt({
      id: studentAId,
      email: `${runId}_sa@test.local`,
      role: "student",
    });
    studentBToken = signTestJwt({
      id: studentBId,
      email: `${runId}_sb@test.local`,
      role: "student",
    });
    managerAToken = signTestJwt({
      id: managerAId,
      email: `${runId}_ma@test.local`,
      role: "manager",
    });
    managerBToken = signTestJwt({
      id: managerBId,
      email: `${runId}_mb@test.local`,
      role: "manager",
    });
    adminToken = signTestJwt({
      id: adminId,
      email: `${runId}_ad@test.local`,
      role: "admin",
    });

    // Grab an active daily full-day plan (or monthly full-day plan)
    const [plans] = await pool.query<RowDataPacket[]>(
      `SELECT id FROM pricing_plans WHERE is_active = TRUE AND duration_type = 'daily' AND shift_type = 'full' LIMIT 1`,
    );
    if (plans.length > 0) {
      planId = Number(plans[0].id);
    } else {
      const [anyPlan] = await pool.query<RowDataPacket[]>(
        `SELECT id FROM pricing_plans WHERE is_active = TRUE LIMIT 1`,
      );
      planId = Number(anyPlan[0].id);
    }

    // Create dedicated test seats so we never disturb seeded seats
    const [s1] = await pool.query<ResultSetHeader>(
      `INSERT INTO seats (seat_identifier, is_operational) VALUES (?, TRUE)`,
      [`T-${runId.slice(-6)}-1`],
    );
    raceSeatId = s1.insertId;
    createdSeatIds.push(raceSeatId);

    const [s2] = await pool.query<ResultSetHeader>(
      `INSERT INTO seats (seat_identifier, is_operational) VALUES (?, TRUE)`,
      [`T-${runId.slice(-6)}-2`],
    );
    piiSeatId = s2.insertId;
    createdSeatIds.push(piiSeatId);
  });

  afterAll(async () => {
    if (!shouldRunLive) return;
    if (createdSubIds.length > 0) {
      await pool.query(
        `DELETE FROM seat_slot_allocations WHERE subscription_id IN (?)`,
        [createdSubIds],
      );
      await pool.query(
        `DELETE FROM seat_allocations WHERE subscription_id IN (?)`,
        [createdSubIds],
      );
      await pool.query(`DELETE FROM subscriptions WHERE id IN (?)`, [
        createdSubIds,
      ]);
    }
    if (createdUserIds.length > 0) {
      await pool.query(`DELETE FROM audit_logs WHERE actor_id IN (?)`, [
        createdUserIds,
      ]);
      await pool.query(`DELETE FROM wallet_transactions WHERE user_id IN (?)`, [
        createdUserIds,
      ]);
      await pool.query(`DELETE FROM password_resets WHERE user_id IN (?)`, [
        createdUserIds,
      ]);
      await pool.query(
        `DELETE FROM seat_slot_allocations WHERE subscription_id IN (SELECT id FROM subscriptions WHERE user_id IN (?))`,
        [createdUserIds],
      );
      await pool.query(
        `DELETE FROM seat_allocations WHERE subscription_id IN (SELECT id FROM subscriptions WHERE user_id IN (?))`,
        [createdUserIds],
      );
      await pool.query(`DELETE FROM subscriptions WHERE user_id IN (?)`, [
        createdUserIds,
      ]);
    }
    if (createdClosureIds.length > 0) {
      await pool.query(`DELETE FROM library_closures WHERE id IN (?)`, [
        createdClosureIds,
      ]);
    }
    if (createdSeatIds.length > 0) {
      await pool.query(`DELETE FROM seats WHERE id IN (?)`, [createdSeatIds]);
    }
    if (createdUserIds.length > 0) {
      await pool.query(`DELETE FROM users WHERE id IN (?)`, [createdUserIds]);
    }
  });

  // S1: 20 parallel payout requests with ₹900 credit
  it.skipIf(!shouldRunLive)(
    "S1: allows at most 1 of 20 parallel ₹900 payouts and keeps balance >= 0",
    async () => {
      const requests = Array.from({ length: 20 }, () =>
        request(app)
          .post("/api/wallet/redeem")
          .set("Authorization", `Bearer ${studentAToken}`)
          .send({ amount: 900 }),
      );
      const responses = await Promise.all(requests);
      const accepted = responses.filter((r) => r.status === 201);
      const rejected = responses.filter((r) => r.status === 400);

      expect(accepted).toHaveLength(1);
      expect(rejected).toHaveLength(19);

      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT credit_balance FROM users WHERE id = ?",
        [studentAId],
      );
      expect(Number(rows[0].credit_balance)).toBe(0);
    },
  );

  // S3: Separation of duties on payout approval
  it.skipIf(!shouldRunLive)(
    "S3: blocks creator manager from approving payout tied to their closure, allows other manager",
    async () => {
      const closureDate = futureDate(45);
      const [closureRes] = await pool.query<ResultSetHeader>(
        `INSERT INTO library_closures (closure_date, reason, created_by) VALUES (?, 'SoD Test', ?)`,
        [closureDate, managerAId],
      );
      createdClosureIds.push(closureRes.insertId);

      // Give Student B a closure_credit linked to Manager A's closure and a pending payout
      await pool.query(
        `INSERT INTO wallet_transactions (user_id, amount, type, status, description, source_closure_id)
         VALUES (?, 100, 'closure_credit', 'completed', 'Closure credit SoD test', ?)`,
        [studentBId, closureRes.insertId],
      );
      const [payoutRes] = await pool.query<ResultSetHeader>(
        `INSERT INTO wallet_transactions (user_id, amount, type, status, description)
         VALUES (?, 100, 'refund_payout', 'pending_payout', 'SoD payout test')`,
        [studentBId],
      );

      // Manager A tries to approve -> must be 403
      const selfAttempt = await request(app)
        .patch(`/api/wallet/payouts/${payoutRes.insertId}`)
        .set("Authorization", `Bearer ${managerAToken}`)
        .send({ status: "completed" });
      expect(selfAttempt.status).toBe(403);

      // Manager B approves -> must be 200 (also verifies D1 updated_at column works!)
      const otherAttempt = await request(app)
        .patch(`/api/wallet/payouts/${payoutRes.insertId}`)
        .set("Authorization", `Bearer ${managerBToken}`)
        .send({ status: "completed" });
      expect(otherAttempt.status).toBe(200);

      // PR3: Verify audit_logs entry created
      const [audits] = await pool.query<RowDataPacket[]>(
        `SELECT actor_id, action, target_type, target_id FROM audit_logs
         WHERE target_type = 'wallet_transaction' AND target_id = ?`,
        [String(payoutRes.insertId)],
      );
      expect(audits.length).toBeGreaterThanOrEqual(1);
      expect(audits[0].actor_id).toBe(managerBId);
      expect(audits[0].action).toBe("payout.completed");
    },
  );

  // S4: Students must NOT receive co-student PII on GET /api/seats
  it.skipIf(!shouldRunLive)(
    "S4: GET /api/seats returns zero user_name or user_email to student callers",
    async () => {
      const res = await request(app)
        .get("/api/seats")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(res.status).toBe(200);
      const raw = JSON.stringify(res.body);
      expect(raw).not.toContain("user_name");
      expect(raw).not.toContain("user_email");
    },
  );

  // S5: Booking is stored as pending (not completed) with no payment step
  it.skipIf(!shouldRunLive)(
    "S5: POST /api/bookings creates a pending booking, not completed",
    async () => {
      const startDate = futureDate(10);
      const res = await request(app)
        .post("/api/bookings")
        .set("Authorization", `Bearer ${studentAToken}`)
        .send({
          seat_id: piiSeatId,
          pricing_plan_id: planId,
          start_date: startDate,
          shift: "full",
        });
      expect(res.status).toBe(201);
      const subId =
        res.body?.subscription?.id ??
        res.body?.subscription_id ??
        res.body?.booking?.id ??
        res.body?.id;
      expect(subId).toBeTruthy();
      createdSubIds.push(Number(subId));

      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT payment_status FROM subscriptions WHERE id = ?",
        [subId],
      );
      expect(rows[0].payment_status).toBe("pending");
    },
  );

  // S6: Default admin credentials admin@library.com / Admin@123 must fail
  it.skipIf(!shouldRunLive)(
    "S6: rejects default admin@library.com / Admin@123 login after seed",
    async () => {
      const res = await request(app)
        .post("/api/auth/login")
        .send({ email: "admin@library.com", password: "Admin@123" });
      expect(res.status).toBe(401);
    },
  );

  // S7: 7-day JWT invalidated after password change
  it.skipIf(!shouldRunLive)(
    "S7: invalidates old 7-day JWT immediately after password change",
    async () => {
      const email = `${runId}_pwd@test.local`;
      const hash = await bcrypt.hash("OldPassword123!", 10);
      const [uRes] = await pool.query<ResultSetHeader>(
        `INSERT INTO users (name, email, password_hash, role, status, consent_accepted_at)
         VALUES ('Pwd User', ?, ?, 'student', 'active', NOW())`,
        [email, hash],
      );
      createdUserIds.push(uRes.insertId);

      const oldToken = signTestJwt({
        id: uRes.insertId,
        email,
        role: "student",
        token_version: 0,
      });
      const before = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${oldToken}`);
      expect(before.status).toBe(200);

      const change = await request(app)
        .post("/api/auth/change-password")
        .set("Authorization", `Bearer ${oldToken}`)
        .send({
          currentPassword: "OldPassword123!",
          newPassword: "NewPassword456!",
        });
      expect(change.status).toBe(200);

      const after = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${oldToken}`);
      expect(after.status).toBe(401);
    },
  );

  // S8: Forgot password stores SHA-256 hash in password_resets.token (not plaintext)
  it.skipIf(!shouldRunLive)(
    "S8: stores hashed reset token in DB (64-char hex SHA-256)",
    async () => {
      const email = `${runId}_rst@test.local`;
      const hash = await bcrypt.hash("ResetPass123!", 10);
      const [uRes] = await pool.query<ResultSetHeader>(
        `INSERT INTO users (name, email, password_hash, role, status, consent_accepted_at)
         VALUES ('Reset User', ?, ?, 'student', 'active', NOW())`,
        [email, hash],
      );
      createdUserIds.push(uRes.insertId);

      await request(app).post("/api/auth/forgot-password").send({ email });
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT token FROM password_resets WHERE user_id = ? ORDER BY id DESC LIMIT 1",
        [uRes.insertId],
      );
      if (rows.length > 0) {
        expect(String(rows[0].token)).toMatch(/^[a-f0-9]{64}$/);
      }
    },
  );

  // S10: Registration uniform non-enumerating response & rate limiting
  it.skipIf(!shouldRunLive)(
    "S10: returns identical status/message for duplicate vs new email on register",
    async () => {
      const existingEmail = `${runId}_sa@test.local`;
      const newEmail = `${runId}_brandnew@test.local`;

      const r1 = await request(app).post("/api/auth/register").send({
        name: "Dup Test",
        email: existingEmail,
        password: "StrongPassword123!",
        consent_accepted: true,
      });
      const r2 = await request(app).post("/api/auth/register").send({
        name: "New Test",
        email: newEmail,
        password: "StrongPassword123!",
        consent_accepted: true,
      });

      expect(r1.status).toBe(r2.status);
      expect(r1.status).not.toBe(409);
      expect(r1.body.message).toBe(r2.body.message);

      // Clean up newly created user
      const [u] = await pool.query<RowDataPacket[]>(
        "SELECT id FROM users WHERE email = ?",
        [newEmail],
      );
      if (u.length > 0) createdUserIds.push(Number(u[0].id));
    },
  );

  // S11: Admin negative price edit rejected with 422
  it.skipIf(!shouldRunLive)(
    "S11: rejects PATCH /api/pricing-plans/:id with negative price (-500)",
    async () => {
      const res = await request(app)
        .patch(`/api/pricing-plans/${planId}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ price: -500 });
      expect(res.status).toBe(422);
    },
  );

  // Baseline: Staff route RBAC & SQL injection
  it.skipIf(!shouldRunLive)(
    "Baseline: blocks student from staff routes and resists SQLi login payload",
    async () => {
      const staffRes = await request(app)
        .get("/api/bookings")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(staffRes.status).toBe(403);

      const sqli = await request(app)
        .post("/api/auth/login")
        .send({ email: "' OR 1=1 --", password: "anything" });
      expect([400, 401, 422]).toContain(sqli.status);
    },
  );

  // Baseline: 200 concurrent students booking the same seat -> 1 x 201, 199 x 409
  it.skipIf(!shouldRunLive)(
    "Baseline: 200 concurrent students booking one seat yields exactly 1 booking and 199 conflicts",
    async () => {
      const raceDate = futureDate(20);
      const hash = await bcrypt.hash("RacePass123!", 4);
      const batchValues = Array.from({ length: 200 }, (_, i) => [
        `Racer ${i}`,
        `${runId}_racer_${i}@test.local`,
        hash,
        "student",
        "active",
        new Date(),
      ]);
      await pool.query(
        `INSERT INTO users (name, email, password_hash, role, status, consent_accepted_at) VALUES ?`,
        [batchValues],
      );
      const [racers] = await pool.query<RowDataPacket[]>(
        `SELECT id, email FROM users WHERE email LIKE ?`,
        [`${runId}_racer_%@test.local`],
      );
      expect(racers).toHaveLength(200);
      for (const r of racers) createdUserIds.push(Number(r.id));

      const tokens = racers.map((r) =>
        signTestJwt({
          id: Number(r.id),
          email: String(r.email),
          role: "student",
        }),
      );
      const results = await Promise.all(
        tokens.map((tok) =>
          request(app)
            .post("/api/bookings")
            .set("Authorization", `Bearer ${tok}`)
            .send({
              seat_id: raceSeatId,
              pricing_plan_id: planId,
              start_date: raceDate,
              shift: "full",
            }),
        ),
      );

      const created = results.filter((r) => r.status === 201);
      const conflicts = results.filter((r) => r.status === 409);
      expect(created).toHaveLength(1);
      expect(conflicts).toHaveLength(199);

      const subId =
        created[0].body?.subscription_id ??
        created[0].body?.booking?.id ??
        created[0].body?.id;
      if (subId) createdSubIds.push(Number(subId));
    },
    30_000,
  );

  // PR2: DPDP data export and erasure endpoints
  it.skipIf(!shouldRunLive)(
    "PR2: GET /api/me/export returns user data and DELETE /api/me anonymizes PII",
    async () => {
      const email = `${runId}_dpdp@test.local`;
      const hash = await bcrypt.hash("DpdpPass123!", 10);
      const [uRes] = await pool.query<ResultSetHeader>(
        `INSERT INTO users (name, email, password_hash, role, status, consent_accepted_at)
         VALUES ('DPDP User', ?, ?, 'student', 'active', NOW())`,
        [email, hash],
      );
      createdUserIds.push(uRes.insertId);
      const tok = signTestJwt({ id: uRes.insertId, email, role: "student" });

      const exp = await request(app)
        .get("/api/me/export")
        .set("Authorization", `Bearer ${tok}`);
      expect(exp.status).toBe(200);
      expect(JSON.stringify(exp.body)).toContain(email);

      const del = await request(app)
        .delete("/api/me")
        .set("Authorization", `Bearer ${tok}`);
      expect([200, 204]).toContain(del.status);

      const [afterRows] = await pool.query<RowDataPacket[]>(
        "SELECT name, email, deleted_at FROM users WHERE id = ?",
        [uRes.insertId],
      );
      expect(afterRows[0].deleted_at).not.toBeNull();
      expect(String(afterRows[0].email)).not.toBe(email);
    },
  );
});
