import { Router } from "express";
import { createClosure, listClosures } from "../controllers/closuresController";
import { authenticate, authorizeRoles } from "../middleware/auth";

const router = Router();

// Authenticated users can view closure dates; only staff can create them.
router.get(
  "/",
  authenticate,
  authorizeRoles("student", "manager", "admin"),
  listClosures,
);

// Manager/Admin: create a library closure (auto-credits affected users)
router.post(
  "/",
  authenticate,
  authorizeRoles("manager", "admin"),
  createClosure,
);

export default router;
