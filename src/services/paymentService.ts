import crypto from "crypto";
import type {
  PoolConnection,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise";
import { withTransaction } from "../utils/withTransaction";
import { todayIST } from "../utils/dateHelpers";
import { logger } from "../utils/logger";
import { releaseSubscriptionAllocations } from "./seatAllocationService";
import { creditWallet } from "./walletService";
import { recordAuditLog } from "./auditService";

export const PENDING_HOLD_MINUTES = 20;

export function isRazorpayConfigured(): boolean {
  return Boolean(
    process.env.RAZORPAY_KEY_ID?.trim() &&
    process.env.RAZORPAY_KEY_SECRET?.trim(),
  );
}

/**
 * Verifies a Razorpay checkout signature using constant-time HMAC-SHA256 comparison.
 */
export function verifyRazorpaySignature(params: {
  orderId: string;
  paymentId: string;
  signature: string;
  secret?: string;
}): boolean {
  const keySecret = params.secret ?? process.env.RAZORPAY_KEY_SECRET ?? "";
  if (!keySecret || !params.orderId || !params.paymentId || !params.signature) {
    return false;
  }
  const expected = crypto
    .createHmac("sha256", keySecret)
    .update(`${params.orderId}|${params.paymentId}`)
    .digest("hex");

  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(params.signature, "utf8");
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Verifies a Razorpay webhook payload HMAC-SHA256 signature.
 */
export function verifyWebhookSignature(
  rawBody: string | Buffer,
  signature: string,
  webhookSecret?: string,
): boolean {
  const secret = webhookSecret ?? process.env.RAZORPAY_WEBHOOK_SECRET ?? "";
  if (!secret || !signature) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(signature, "utf8");
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Creates a Razorpay Order using the REST API (no extra SDK dependency).
 */
export async function createRazorpayOrder(
  amountRupees: number,
  receipt: string,
): Promise<{ id: string; amount: number; currency: string }> {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !keySecret) {
    const err = new Error("Payment gateway not configured.");
    (err as any).statusCode = 503;
    throw err;
  }

  const amountPaise = Math.round(amountRupees * 100);
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
  const response = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      amount: amountPaise,
      currency: "INR",
      receipt,
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    logger.error("razorpay_order_failed", {
      status: response.status,
      body: text.slice(0, 200),
    });
    const err = new Error("Unable to create payment order.");
    (err as any).statusCode = 502;
    throw err;
  }

  return (await response.json()) as {
    id: string;
    amount: number;
    currency: string;
  };
}

/**
 * Atomically marks a pending subscription as paid/completed inside an active transaction.
 */
export async function confirmBookingPayment(
  conn: PoolConnection,
  subscriptionId: number,
  provider: "razorpay" | "pay_at_desk",
  options: {
    providerOrderId?: string;
    providerPaymentId?: string;
    confirmedBy?: number;
  } = {},
): Promise<{ ok: boolean; status: number; error?: string }> {
  const [[sub]] = await conn.query<RowDataPacket[]>(
    `SELECT id, user_id, amount_paid, payment_status, hold_expires_at,
            DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date,
            DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date
     FROM subscriptions
     WHERE id = ?
     FOR UPDATE`,
    [subscriptionId],
  );

  if (!sub) {
    return { ok: false, status: 404, error: "Booking not found." };
  }
  if (sub.payment_status === "completed") {
    return { ok: true, status: 200 }; // idempotent
  }

  await conn.query(
    `UPDATE subscriptions
     SET payment_status = 'completed', payment_method = ?, hold_expires_at = NULL, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [provider, subscriptionId],
  );

  await conn.query<ResultSetHeader>(
    `INSERT INTO payments (subscription_id, user_id, provider, provider_order_id, provider_payment_id, amount, currency, status, confirmed_by)
     VALUES (?, ?, ?, ?, ?, ?, 'INR', 'captured', ?)
     ON DUPLICATE KEY UPDATE
       provider_payment_id = COALESCE(VALUES(provider_payment_id), provider_payment_id),
       status = 'captured',
       confirmed_by = COALESCE(VALUES(confirmed_by), confirmed_by),
       updated_at = CURRENT_TIMESTAMP`,
    [
      subscriptionId,
      sub.user_id,
      provider,
      options.providerOrderId ?? null,
      options.providerPaymentId ?? null,
      Number(sub.amount_paid),
      options.confirmedBy ?? null,
    ],
  );

  const today = todayIST();
  if (sub.start_date <= today && sub.end_date >= today) {
    await conn.query(
      "UPDATE users SET status = 'active' WHERE id = ? AND status != 'blacklisted'",
      [sub.user_id],
    );
  }

  if (options.confirmedBy) {
    await recordAuditLog(conn, {
      actorId: options.confirmedBy,
      action: "payment.confirm_desk",
      targetType: "subscription",
      targetId: subscriptionId,
      metadata: {
        provider,
        amount: Number(sub.amount_paid),
        user_id: sub.user_id,
      },
    });
  }

  return { ok: true, status: 200 };
}

/**
 * Releases expired pending bookings (hold_expires_at < NOW()), freeing their seats
 * and refunding any wallet credit that had been applied during hold creation.
 */
export async function expireStalePendingBookings(): Promise<number> {
  return withTransaction(async (conn) => {
    const [expired] = await conn.query<RowDataPacket[]>(
      `SELECT id, user_id, wallet_discount
       FROM subscriptions
       WHERE payment_status = 'pending'
         AND hold_expires_at IS NOT NULL
         AND hold_expires_at < NOW()
       FOR UPDATE`,
    );

    if (!expired.length) return 0;

    for (const row of expired) {
      const subId = Number(row.id);
      await releaseSubscriptionAllocations(conn, subId);

      const discount = Number(row.wallet_discount ?? 0);
      if (discount > 0) {
        await creditWallet(
          conn,
          Number(row.user_id),
          discount,
          `Auto-refund for expired pending booking #${subId}`,
        );
      }

      await conn.query(
        "UPDATE subscriptions SET hold_expires_at = NULL, wallet_discount = 0.00, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        [subId],
      );
      await conn.query(
        "UPDATE payments SET status = 'expired', updated_at = CURRENT_TIMESTAMP WHERE subscription_id = ? AND status = 'created'",
        [subId],
      );
    }

    logger.info("expired_pending_bookings", { count: expired.length });
    return expired.length;
  });
}
