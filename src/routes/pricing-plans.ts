import { Router } from "express";
import {
  listPricingPlans,
  updatePricingPlan,
} from "../controllers/pricingPlansController";
import { authenticate, authorizeRoles } from "../middleware/auth";

const router = Router();

// Public: list all active pricing plans
router.get("/", listPricingPlans);

// Admin only: update a pricing plan
router.patch("/:id", authenticate, authorizeRoles("admin"), updatePricingPlan);

export default router;
