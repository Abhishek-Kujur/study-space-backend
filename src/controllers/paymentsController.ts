import { Request, Response, NextFunction } from "express";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import pool from "../db";
import { withTransaction } from "../utils/withTransaction";
import {
  confirmBookingPayment,
  createRazorpayOrder,
  isRazorpayConfigured,
  verifyRazorpaySignature,
  verifyWebhookSignature,
} from "../services/paymentService";

/**
 * POST /api/payments/razorpay/order — Student
 * Creates a Razorpay order for the student's own pending booking.
 */
export const createOrder = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const subscriptionId = Number(req.body?.subscription_id);
    if (!Number.isSafeInteger(subscriptionId) || subscriptionId < 1) {
      res.status(422).json({ error: "Valid subscription_id is required." });
      return;
    }

    if (!isRazorpayConfigured()) {
      res.status(503).json({
        error: "Payment gateway not configured. Please use Pay at Desk.",
      });
      return;
    }

    const [[sub]] = await pool.query<RowDataPacket[]>(
      `SELECT id, user_id, amount_paid, payment_status, hold_expires_at
       FROM subscriptions WHERE id = ? AND user_id = ? LIMIT 1`,
      [subscriptionId, req.user!.id],
    );
    if (!sub) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }
    if (sub.payment_status !== "pending") {
      res.status(400).json({ error: "This booking is already paid." });
      return;
    }
    const amount = Number(sub.amount_paid);
    if (!Number.isFinite(amount) || amount <= 0) {
      res
        .status(400)
        .json({ error: "No online payment is due for this booking." });
      return;
    }

    const order = await createRazorpayOrder(amount, `sub_${subscriptionId}`);

    await pool.query<ResultSetHeader>(
      `INSERT INTO payments (subscription_id, user_id, provider, provider_order_id, amount, currency, status)
       VALUES (?, ?, 'razorpay', ?, ?, 'INR', 'created')`,
      [subscriptionId, req.user!.id, order.id, amount],
    );

    res.status(201).json({
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key_id: process.env.RAZORPAY_KEY_ID,
    });
  } catch (err: any) {
    if (err?.statusCode) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    next(err);
  }
};

/**
 * POST /api/payments/razorpay/verify — Student
 * Verifies Razorpay checkout signature and marks booking completed.
 */
export const verifyPayment = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const {
      subscription_id,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    } = req.body ?? {};
    const subscriptionId = Number(subscription_id);

    if (
      !Number.isSafeInteger(subscriptionId) ||
      subscriptionId < 1 ||
      typeof razorpay_order_id !== "string" ||
      typeof razorpay_payment_id !== "string" ||
      typeof razorpay_signature !== "string"
    ) {
      res
        .status(422)
        .json({ error: "Missing required payment verification fields." });
      return;
    }

    const valid = verifyRazorpaySignature({
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      signature: razorpay_signature,
    });
    if (!valid) {
      res.status(400).json({ error: "Invalid payment signature." });
      return;
    }

    const result = await withTransaction(async (conn) => {
      const [[sub]] = await conn.query<RowDataPacket[]>(
        "SELECT user_id FROM subscriptions WHERE id = ? LIMIT 1",
        [subscriptionId],
      );
      if (!sub || Number(sub.user_id) !== req.user!.id) {
        return { ok: false, status: 404, error: "Booking not found." };
      }
      return confirmBookingPayment(conn, subscriptionId, "razorpay", {
        providerOrderId: razorpay_order_id,
        providerPaymentId: razorpay_payment_id,
      });
    });

    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    res
      .status(200)
      .json({ message: "Payment verified and booking confirmed." });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/payments/razorpay/webhook — Public (HMAC-SHA256 verified)
 */
export const handleWebhook = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const signature = String(req.headers["x-razorpay-signature"] ?? "");
    const rawBody = JSON.stringify(req.body ?? {});

    if (!verifyWebhookSignature(rawBody, signature)) {
      res.status(400).json({ error: "Invalid webhook signature." });
      return;
    }

    const event = req.body?.event;
    if (event === "payment.captured") {
      const entity = req.body?.payload?.payment?.entity;
      const orderId = entity?.order_id;
      const paymentId = entity?.id;

      if (orderId) {
        await withTransaction(async (conn) => {
          const [[payRow]] = await conn.query<RowDataPacket[]>(
            "SELECT subscription_id FROM payments WHERE provider_order_id = ? LIMIT 1",
            [orderId],
          );
          if (payRow) {
            await confirmBookingPayment(
              conn,
              Number(payRow.subscription_id),
              "razorpay",
              {
                providerOrderId: String(orderId),
                providerPaymentId: paymentId ? String(paymentId) : undefined,
              },
            );
          }
        });
      }
    }

    res.status(200).json({ status: "ok" });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/payments/:subscriptionId/confirm-desk — Manager/Admin
 * Staff confirmation for Pay-at-Desk cash/UPI bookings (writes audit_logs).
 */
export const confirmDeskPayment = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const subscriptionId = Number(req.params.subscriptionId);
    if (!Number.isSafeInteger(subscriptionId) || subscriptionId < 1) {
      res.status(422).json({ error: "Valid subscriptionId is required." });
      return;
    }

    const result = await withTransaction((conn) =>
      confirmBookingPayment(conn, subscriptionId, "pay_at_desk", {
        confirmedBy: req.user!.id,
      }),
    );

    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    res.status(200).json({ message: "Pay-at-Desk payment confirmed." });
  } catch (err) {
    next(err);
  }
};
