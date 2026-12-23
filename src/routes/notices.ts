import { Router } from "express";
import {
  createNotice,
  listNotices,
  deleteNotice,
} from "../controllers/noticesController";
import { authenticate, authorizeRoles } from "../middleware/auth";

const router = Router();

// Any authenticated user: list global + personal notices
router.get("/", authenticate, listNotices);

// Manager/Admin: publish a notice
router.post(
  "/",
  authenticate,
  authorizeRoles("manager", "admin"),
  createNotice,
);

// Manager/Admin: delete a notice
router.delete(
  "/:id",
  authenticate,
  authorizeRoles("manager", "admin"),
  deleteNotice,
);

export default router;
