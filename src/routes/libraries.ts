import { Router } from "express";
import {
  listLibraries,
  createLibrary,
} from "../controllers/librariesController";
import { authenticate, authorizeRoles } from "../middleware/auth";

const router = Router();

router.get("/", listLibraries);
router.post("/", authenticate, authorizeRoles("admin"), createLibrary);

export default router;
