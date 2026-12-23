import { Router } from "express";
import {
  createMaintenanceRequest,
  listMaintenanceRequests,
  resolveMaintenanceRequest,
} from "../controllers/maintenanceController";
import { authenticate, authorizeRoles } from "../middleware/auth";

const router = Router();

// Student: submit a maintenance request
router.post(
  "/",
  authenticate,
  authorizeRoles("student"),
  createMaintenanceRequest,
);

// Manager/Admin: list all maintenance requests
router.get(
  "/",
  authenticate,
  authorizeRoles("manager", "admin"),
  listMaintenanceRequests,
);

// Manager/Admin: resolve a maintenance request
router.patch(
  "/:id/resolve",
  authenticate,
  authorizeRoles("manager", "admin"),
  resolveMaintenanceRequest,
);

export default router;
