import { Router } from "express";
import {
  createOrder,
  verifyPayment,
  handleWebhook,
  confirmDeskPayment,
} from "../controllers/paymentsController";
import { authenticate, authorizeRoles } from "../middleware/auth";

const router = Router();

// Public webhook (verified via HMAC-SHA256 x-razorpay-signature header)
router.post("/razorpay/webhook", handleWebhook);

// Protected student Razorpay checkout routes
router.post(
  "/razorpay/order",
  authenticate,
  authorizeRoles("student"),
  createOrder,
);
router.post(
  "/razorpay/verify",
  authenticate,
  authorizeRoles("student"),
  verifyPayment,
);

// Protected staff Pay-at-Desk confirmation route (records audit_logs)
router.post(
  "/:subscriptionId/confirm-desk",
  authenticate,
  authorizeRoles("manager", "admin"),
  confirmDeskPayment,
);

export default router;
