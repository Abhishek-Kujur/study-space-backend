import express, { Application, Request, Response, NextFunction } from "express";
import helmet from "helmet";
import dotenv from "dotenv";

dotenv.config();

import authRoutes from "./routes/auth";
import seatRoutes from "./routes/seats";
import bookingRoutes from "./routes/bookings";
import usersRouter from "./routes/users";
import closuresRouter from "./routes/closures";
import walletRouter from "./routes/wallet";
import pricingRouter from "./routes/pricing-plans";
import maintenanceRouter from "./routes/maintenance";
import noticesRouter from "./routes/notices";
import paymentsRouter from "./routes/payments";
import meRouter from "./routes/me";
import librariesRouter from "./routes/libraries";
import attendanceRouter from "./routes/attendance";
import reportsRouter from "./routes/reports";
import pool from "./db";
import { logger } from "./utils/logger";
import { expireStalePendingBookings } from "./services/paymentService";

const app: Application = express();
const PORT = process.env.PORT || 5000;

// S9: Hide Express fingerprint and apply security HTTP headers
app.disable("x-powered-by");
app.use(
  helmet({
    frameguard: { action: "deny" },
    noSniff: true,
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
  }),
);

if (process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

// A blank allowlist defaults to the frontend in development and stays empty in production.
const configuredOrigins = (process.env.CORS_ORIGIN ?? "")
  .split(",")
  .map((origin) => origin.trim().replace(/\/$/, ""))
  .filter(Boolean);
const allowedOrigins = new Set(configuredOrigins);
if (allowedOrigins.size === 0 && process.env.NODE_ENV !== "production") {
  const frontendOrigin =
    process.env.FRONTEND_URL?.trim() || "http://localhost:3000";
  allowedOrigins.add(frontendOrigin.replace(/\/$/, ""));
}

// --- CORS Middleware (Native) ---
app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.get("Origin");
  res.vary("Origin");
  if (origin && allowedOrigins.has(origin)) {
    res.set("Access-Control-Allow-Origin", origin);
    res.set(
      "Access-Control-Allow-Methods",
      "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    );
    res.set(
      "Access-Control-Allow-Headers",
      "Origin, X-Requested-With, Content-Type, Accept, Authorization",
    );
  }
  if (req.method === "OPTIONS") {
    res.sendStatus(200);
    return;
  }
  next();
});

// --- Middleware ---
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// --- Shared API Router (A4: mounted at both /api and /api/v1) ---
const apiRouter = express.Router();
apiRouter.use("/auth", authRoutes);
apiRouter.use("/seats", seatRoutes);
apiRouter.use("/bookings", bookingRoutes);
apiRouter.use("/users", usersRouter);
apiRouter.use("/closures", closuresRouter);
apiRouter.use("/wallet", walletRouter);
apiRouter.use("/pricing-plans", pricingRouter);
apiRouter.use("/maintenance", maintenanceRouter);
apiRouter.use("/notices", noticesRouter);
apiRouter.use("/payments", paymentsRouter);
apiRouter.use("/me", meRouter);
apiRouter.use("/libraries", librariesRouter);
apiRouter.use("/attendance", attendanceRouter);
apiRouter.use("/reports", reportsRouter);

// --- Health Check (E4: verifies live MySQL connectivity) ---
apiRouter.get("/health", async (_req: Request, res: Response) => {
  try {
    await pool.query("SELECT 1");
    res.status(200).json({
      status: "ok",
      db: "connected",
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    logger.error("health_check_db_failed", { error: err?.message });
    res.status(503).json({
      status: "error",
      db: "disconnected",
      timestamp: new Date().toISOString(),
    });
  }
});

app.use("/api/v1", apiRouter);
app.use("/api", apiRouter);

// --- 404 Handler ---
app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "Route not found." });
});

// --- Global Error Handler ---
app.use(
  (
    err: Error & { type?: string; status?: number },
    _req: Request,
    res: Response,
    _next: NextFunction,
  ) => {
    if (
      err.type === "entity.parse.failed" ||
      (err instanceof SyntaxError && err.status === 400)
    ) {
      res.status(400).json({ error: "Invalid JSON payload." });
      return;
    }
    if (err.type === "entity.too.large" || err.status === 413) {
      res.status(413).json({ error: "Request payload too large." });
      return;
    }
    logger.error("unhandled_error", { message: err.message, stack: err.stack });
    res.status(500).json({ error: "Internal server error." });
  },
);

// S5: Auto-expire unpaid pending booking holds every 60 seconds
const expiryTimer = setInterval(() => {
  void expireStalePendingBookings().catch((err) => {
    logger.error("pending_hold_expiry_failed", { error: err?.message });
  });
}, 60_000);
expiryTimer.unref();

if (process.env.NODE_ENV !== "test") {
  app.listen(PORT, () => {
    logger.info("server_started", { port: PORT });
  });
}

export default app;
