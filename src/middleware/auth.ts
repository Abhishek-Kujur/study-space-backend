import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import pool from "../db";
import { JwtPayload, UserRole } from "../types";

// ─────────────────────────────────────────────────────────────
// authenticate
// Verifies the Bearer JWT, then does a live status check in DB.
// Attaches decoded payload to req.user on success.
// ─────────────────────────────────────────────────────────────
export const authenticate = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res
      .status(401)
      .json({ error: "No token provided. Authorization header missing." });
    return;
  }

  const token = authHeader.split(" ")[1];

  let decoded: JwtPayload;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET as string) as JwtPayload;
  } catch {
    res.status(401).json({ error: "Invalid or expired token." });
    return;
  }

  // Live DB status & token_version check — catches blacklisting & password changes
  try {
    const [rows] = await pool.query<any[]>(
      "SELECT status, deleted_at, token_version FROM users WHERE id = ? LIMIT 1",
      [decoded.id],
    );

    if (!rows || rows.length === 0) {
      res.status(401).json({ error: "User account no longer exists." });
      return;
    }

    const liveStatus = rows[0].status as string;
    const deletedAt = rows[0].deleted_at as Date | null;
    const liveTokenVersion = Number(rows[0].token_version ?? 0);

    if (liveStatus === "blacklisted" || deletedAt) {
      res.status(403).json({ error: "Account is inactive" });
      return;
    }

    // S7: Reject tokens issued before the most recent password change/reset
    if ((decoded.tv ?? 0) !== liveTokenVersion) {
      res
        .status(401)
        .json({ error: "Session invalidated. Please sign in again." });
      return;
    }

    // Attach the payload (with live status) to the request
    req.user = { ...decoded, status: liveStatus as JwtPayload["status"] };
    next();
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// authorizeRoles
// Middleware factory — call after authenticate.
// Returns 403 if req.user.role is not in allowedRoles.
// ─────────────────────────────────────────────────────────────
export const authorizeRoles = (...allowedRoles: UserRole[]) => {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: "Not authenticated." });
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      res.status(403).json({
        error: `Access denied. Required role(s): ${allowedRoles.join(", ")}.`,
      });
      return;
    }

    next();
  };
};
