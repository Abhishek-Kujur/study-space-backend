import { Router } from "express";
import {
  createBooking,
  getMyBookings,
  getAllBookings,
  reassignBooking,
  changeBookingSeat,
} from "../controllers/bookingController";
import { authenticate, authorizeRoles } from "../middleware/auth";

const router = Router();

// All booking routes require authentication
router.use(authenticate);

// Student only: create a booking
router.post("/", authorizeRoles("student"), createBooking);

// Student only: view own bookings
router.get("/my", authorizeRoles("student"), getMyBookings);
router.post("/:id/change-seat", authorizeRoles("student"), changeBookingSeat);

// Manager / Admin only: view all bookings in the system
router.get("/", authorizeRoles("manager", "admin"), getAllBookings);

// Manager / Admin only: reassign a booking to a different seat
router.post(
  "/:id/reassign",
  authorizeRoles("manager", "admin"),
  reassignBooking,
);

export default router;
