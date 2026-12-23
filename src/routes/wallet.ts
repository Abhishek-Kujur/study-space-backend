import { Router } from "express";
import {
  getBalance,
  getMyWallet,
  redeem,
  listPayouts,
  updatePayoutStatus,
} from "../controllers/walletController";
import { authenticate, authorizeRoles } from "../middleware/auth";

const router = Router();

// Student: current balance and complete wallet ledger
router.get("/my", authenticate, authorizeRoles("student"), getMyWallet);

// Student: view wallet balance
router.get("/balance", authenticate, authorizeRoles("student"), getBalance);

// Student: request a payout (redeem credits)
router.post("/redeem", authenticate, authorizeRoles("student"), redeem);

// Students list their own payouts; staff see the pending payout queue.
router.get(
  "/payouts",
  authenticate,
  authorizeRoles("student", "manager", "admin"),
  listPayouts,
);

// Manager/Admin: update payout status (complete or reject)
router.patch(
  "/payouts/:id",
  authenticate,
  authorizeRoles("manager", "admin"),
  updatePayoutStatus,
);

export default router;
