import { Router } from "express";
import {
  getAvailableSeats,
  listAllSeats,
  toggleOperational,
  updateSeatCapacity,
} from "../controllers/seatController";
import { authenticate, authorizeRoles } from "../middleware/auth";

const router = Router();

// Public: availability check
router.get("/availability", getAvailableSeats);

// Protected: all authenticated users can view seat operational status.
router.get(
  "/",
  authenticate,
  authorizeRoles("student", "manager", "admin"),
  listAllSeats,
);

// Protected: dynamic cubicle capacity adjustment (admin only)
router.post(
  "/capacity",
  authenticate,
  authorizeRoles("admin"),
  updateSeatCapacity,
);

// Protected: toggle operational (manager/admin)
router.patch(
  "/:id/operational",
  authenticate,
  authorizeRoles("manager", "admin"),
  toggleOperational,
);

export default router;
