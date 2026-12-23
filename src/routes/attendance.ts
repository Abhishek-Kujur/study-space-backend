import { Router } from "express";
import {
  checkIn,
  checkOut,
  getMyAttendance,
  listAttendance,
} from "../controllers/attendanceController";
import { authenticate, authorizeRoles } from "../middleware/auth";

const router = Router();
router.use(authenticate);

// Both students (self) and staff (desk) can check in/out
router.post(
  "/check-in",
  authorizeRoles("student", "manager", "admin"),
  checkIn,
);
router.post(
  "/check-out",
  authorizeRoles("student", "manager", "admin"),
  checkOut,
);

router.get("/my", authorizeRoles("student"), getMyAttendance);
router.get("/", authorizeRoles("manager", "admin"), listAttendance);

export default router;
