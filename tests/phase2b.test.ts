import crypto from "crypto";
import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  verifyRazorpaySignature,
  verifyWebhookSignature,
} from "../src/services/paymentService";
import {
  conflictingShifts,
  expandShiftToSubSlots,
  findStudentConflict,
} from "../src/services/shiftService";
import { recordAuditLog } from "../src/services/auditService";
import { register } from "../src/controllers/authController";

describe("Phase 2B — Payments, Audit, Shifts & Privacy Tests", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  // S5: Razorpay checkout HMAC-SHA256 verification
  it("S5: verifies valid Razorpay signatures and rejects tampered ones", () => {
    const secret = "test_razorpay_secret_123";
    const orderId = "order_ABC123";
    const paymentId = "pay_XYZ789";
    const validSig = crypto
      .createHmac("sha256", secret)
      .update(`${orderId}|${paymentId}`)
      .digest("hex");

    expect(
      verifyRazorpaySignature({
        orderId,
        paymentId,
        signature: validSig,
        secret,
      }),
    ).toBe(true);
    expect(
      verifyRazorpaySignature({
        orderId,
        paymentId,
        signature: `${validSig}00`,
        secret,
      }),
    ).toBe(false);
    expect(
      verifyRazorpaySignature({
        orderId,
        paymentId: "pay_TAMPERED",
        signature: validSig,
        secret,
      }),
    ).toBe(false);
  });

  // S5: Razorpay webhook HMAC-SHA256 verification
  it("S5: verifies valid webhook signatures and rejects forged payloads", () => {
    const secret = "webhook_secret_456";
    const rawBody = JSON.stringify({ event: "payment.captured" });
    const sig = crypto
      .createHmac("sha256", secret)
      .update(rawBody)
      .digest("hex");

    expect(verifyWebhookSignature(rawBody, sig, secret)).toBe(true);
    expect(verifyWebhookSignature(rawBody + " ", sig, secret)).toBe(false);
  });

  // A5: Shared shiftService rules
  it("A5: shiftService enforces exact overlap matrix and sub-slot expansion", () => {
    expect(conflictingShifts("full")).toEqual([
      "full",
      "first_half",
      "second_half",
    ]);
    expect(conflictingShifts("first_half")).toEqual(["full", "first_half"]);
    expect(conflictingShifts("second_half")).toEqual(["full", "second_half"]);

    expect(expandShiftToSubSlots("full")).toEqual([
      "first_half",
      "second_half",
    ]);
    expect(expandShiftToSubSlots("first_half")).toEqual(["first_half"]);
    expect(expandShiftToSubSlots("second_half")).toEqual(["second_half"]);

    const conflict = findStudentConflict(
      ["2026-12-25"],
      [
        {
          allocation_date: "2026-12-25",
          shift: "first_half",
          subscription_id: 1,
          seat_identifier: "C1",
          start_date: "2026-12-25",
          end_date: "2026-12-25",
        },
      ],
      "first_half",
      "daily",
    );
    expect(conflict).not.toBeNull();
  });

  // PR3: recordAuditLog writes expected parameters
  it("PR3: recordAuditLog inserts actor, action, target, and JSON metadata", async () => {
    const query = vi.fn().mockResolvedValue([{ insertId: 42 }]);
    const id = await recordAuditLog({ query } as any, {
      actorId: 7,
      action: "payout.completed",
      targetType: "wallet_transaction",
      targetId: 99,
      metadata: { amount: 500 },
    });

    expect(id).toBe(42);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("INSERT INTO audit_logs");
    expect(params).toEqual([
      7,
      "payout.completed",
      "wallet_transaction",
      "99",
      '{"amount":500}',
    ]);
  });

  // PR1: Registration requires explicit privacy consent
  it("PR1: registration rejects requests without consent_accepted === true", async () => {
    const req = {
      body: {
        name: "Test Student",
        email: "student@example.com",
        password: "StrongPassword123",
        consent_accepted: false,
      },
    } as any;
    const json = vi.fn();
    const status = vi.fn().mockReturnValue({ json });
    const res = { status, json } as any;
    const next = vi.fn();

    await register(req, res, next);

    expect(status).toHaveBeenCalledWith(422);
    expect(json).toHaveBeenCalledWith({
      error: "Validation failed.",
      details: ["You must accept the privacy notice to create an account."],
    });
  });
});
