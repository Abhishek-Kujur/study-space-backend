import { Router } from "express";
import { exportMyData, deleteMyAccount } from "../controllers/meController";
import { authenticate } from "../middleware/auth";

const router = Router();

router.use(authenticate);

// DPDP Act 2023: data export & erasure
router.get("/export", exportMyData);
router.delete("/", deleteMyAccount);

export default router;
