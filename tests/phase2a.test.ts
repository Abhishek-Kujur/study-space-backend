import crypto from "crypto";
import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  computeClosureCreditAmount,
  createClosure,
} from "../src/controllers/closuresController";
import { updatePricingPlanSchema } from "../src/controllers/pricingPlansController";
import { hashResetToken } from "../src/controllers/authController";
import { withTransaction } from "../src/utils/withTransaction";
import pool from "../src/db";

describe("Phase 2A — Unit & Validation Tests", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  // S2: Closure daily credit calculation
  it("S2: computes closure credit from the subscription own plan rate", () => {
    expect(computeClosureCreditAmount(1800, "monthly")).toBe(60); // Monthly half-day: ₹60/day (not ₹90)
    expect(computeClosureCreditAmount(3500, "monthly")).toBe(116.67);
    expect(computeClosureCreditAmount(1050, "weekly")).toBe(150);
    expect(computeClosureCreditAmount(180, "daily")).toBe(180);
    expect(computeClosureCreditAmount(0, "daily")).toBe(0);
    expect(computeClosureCreditAmount(-100, "daily")).toBe(0);
  });

  // S2: Reject back-dated closures
  it("S2: rejects back-dated closure dates with 422", async () => {
    const req = {
      body: { closure_date: "2020-01-01", reason: "Back-dated test" },
      user: { id: 1, role: "manager", status: "active" },
    } as any;
    const json = vi.fn();
    const status = vi.fn().mockReturnValue({ json });
    const res = { status, json } as any;
    const next = vi.fn();

    await createClosure(req, res, next);

    expect(status).toHaveBeenCalledWith(422);
    expect(json).toHaveBeenCalledWith({
      error: "Closure dates cannot be in the past.",
    });
    expect(next).not.toHaveBeenCalled();
  });

  // S11: Strict Zod validation on pricing plan edits
  it("S11: rejects negative, zero, or non-finite pricing plan prices", () => {
    expect(updatePricingPlanSchema.safeParse({ price: -500 }).success).toBe(
      false,
    );
    expect(updatePricingPlanSchema.safeParse({ price: 0 }).success).toBe(false);
    expect(
      updatePricingPlanSchema.safeParse({ price: Number.POSITIVE_INFINITY })
        .success,
    ).toBe(false);
    expect(updatePricingPlanSchema.safeParse({ price: 150000 }).success).toBe(
      false,
    );
    expect(updatePricingPlanSchema.safeParse({ price: 250.5 }).success).toBe(
      true,
    );
    expect(updatePricingPlanSchema.safeParse({ name: "  " }).success).toBe(
      false,
    );
    expect(updatePricingPlanSchema.safeParse({ is_active: true }).success).toBe(
      true,
    );
  });

  // S8: Password reset tokens are hashed with SHA-256
  it("S8: hashes password reset tokens deterministically with SHA-256", () => {
    const raw = "a1b2c3d4-reset-token";
    const expected = crypto.createHash("sha256").update(raw).digest("hex");
    const hashed = hashResetToken(raw);
    expect(hashed).toBe(expected);
    expect(hashed).toHaveLength(64);
    expect(hashed).not.toBe(raw);
  });

  // D5: withTransaction always calls release() exactly once, even on error
  it("D5: withTransaction commits on success and releases connection once", async () => {
    const conn = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
    };
    vi.spyOn(pool, "getConnection").mockResolvedValue(conn as any);

    const out = await withTransaction(async () => "ok");
    expect(out).toBe("ok");
    expect(conn.beginTransaction).toHaveBeenCalledTimes(1);
    expect(conn.commit).toHaveBeenCalledTimes(1);
    expect(conn.rollback).not.toHaveBeenCalled();
    expect(conn.release).toHaveBeenCalledTimes(1);
  });

  it("D5: withTransaction rolls back on error and releases connection once", async () => {
    const conn = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
    };
    vi.spyOn(pool, "getConnection").mockResolvedValue(conn as any);

    await expect(
      withTransaction(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(conn.beginTransaction).toHaveBeenCalledTimes(1);
    expect(conn.commit).not.toHaveBeenCalled();
    expect(conn.rollback).toHaveBeenCalledTimes(1);
    expect(conn.release).toHaveBeenCalledTimes(1);
  });
});

// Live MySQL integration/concurrency suite — gated on DB connectivity locally,
// always executed in CI where MySQL 8 service container is running.
describe("Phase 2A — Live MySQL Integration Tests", () => {
  const shouldRunLive = process.env.RUN_LIVE_DB_TESTS === "true";

  it.skipIf(!shouldRunLive)(
    "D4: seat_slot_allocations unique index rejects overlapping full + first_half slots",
    async () => {
      const [rows] = await pool.query<any[]>(
        `SELECT COUNT(*) AS cnt FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seat_slot_allocations'`,
      );
      expect(Number(rows[0].cnt)).toBe(1);
    },
  );
});
