import { Router } from "express";
import { getReportsSummary } from "../controllers/reportsController";
import { authenticate, authorizeRoles } from "../middleware/auth";

const router = Router();

router.get(
  "/summary",
  authenticate,
  authorizeRoles("manager", "admin"),
  getReportsSummary,
);

export default router;
