import { Router } from "express";
import {
  listUsers,
  getUser,
  updateUserStatus,
  softDeleteUser,
  getUserHistory,
} from "../controllers/usersController";
import { authenticate, authorizeRoles } from "../middleware/auth";

const router = Router();

// Admin/Manager: list all users
router.get("/", authenticate, authorizeRoles("admin", "manager"), listUsers);

// Admin/Manager: view a single user
router.get("/:id", authenticate, authorizeRoles("admin", "manager"), getUser);

// Admin/Manager: update status (controller enforces manager restrictions)
router.patch(
  "/:id/status",
  authenticate,
  authorizeRoles("admin", "manager"),
  updateUserStatus,
);

// Admin only: soft delete a user
router.delete("/:id", authenticate, authorizeRoles("admin"), softDeleteUser);

// Admin/Manager: view user booking history
router.get(
  "/:id/history",
  authenticate,
  authorizeRoles("admin", "manager"),
  getUserHistory,
);

export default router;
