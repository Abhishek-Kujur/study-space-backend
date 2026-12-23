import { Request, Response, NextFunction } from "express";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import type { RowDataPacket } from "mysql2/promise";
import pool from "../db";
import { JwtPayload, UserRole, UserStatus } from "../types";
import { todayIST } from "../utils/dateHelpers";
import { buildEffectiveUserStatusSql } from "../utils/userStatus";

const EFFECTIVE_STATUS_SQL = buildEffectiveUserStatusSql("u");
const BCRYPT_ROUNDS = 12;
const UNIFORM_REGISTER_MESSAGE =
  "If this email is eligible, your account has been created. Please sign in.";

/** SHA-256 hash a raw password-reset token before storing or querying in DB (S8). */
export const hashResetToken = (token: string): string =>
  crypto.createHash("sha256").update(token).digest("hex");

// ── Helper: sign a JWT ────────────────────────────────────────
const signToken = (payload: JwtPayload): string =>
  jwt.sign(
    payload,
    process.env.JWT_SECRET as string,
    {
      expiresIn: (process.env.JWT_EXPIRES_IN as string) || "7d",
    } as jwt.SignOptions,
  );

// ── Helper: manual field validation ──────────────────────────
interface ValidationResult {
  valid: boolean;
  errors: string[];
}

const validateRegisterInput = (
  name: unknown,
  email: unknown,
  password: unknown,
): ValidationResult => {
  const errors: string[] = [];

  if (!name || typeof name !== "string" || name.trim().length < 2) {
    errors.push("name must be at least 2 characters.");
  }
  if (
    !email ||
    typeof email !== "string" ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    errors.push("A valid email is required.");
  }
  if (!password || typeof password !== "string" || password.length < 8) {
    errors.push("password must be at least 8 characters.");
  }

  return { valid: errors.length === 0, errors };
};

const validateLoginInput = (
  email: unknown,
  password: unknown,
): ValidationResult => {
  const errors: string[] = [];
  if (!email || typeof email !== "string") errors.push("email is required.");
  if (!password || typeof password !== "string")
    errors.push("password is required.");
  return { valid: errors.length === 0, errors };
};

// ─────────────────────────────────────────────────────────────
// POST /api/auth/register   — Public (Student self-registration)
// ─────────────────────────────────────────────────────────────
export const register = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { name, email, password, consent_accepted } = req.body;

    const { valid, errors } = validateRegisterInput(name, email, password);
    if (!valid) {
      res.status(422).json({ error: "Validation failed.", details: errors });
      return;
    }

    // PR1: Require explicit privacy consent at registration (DPDP Act 2023)
    if (consent_accepted !== true) {
      res.status(422).json({
        error: "Validation failed.",
        details: ["You must accept the privacy notice to create an account."],
      });
      return;
    }

    const normalizedEmail = email.trim().toLowerCase();
    // Check email uniqueness without revealing account existence (S10)
    const [existing] = await pool.query<any[]>(
      "SELECT id FROM users WHERE email = ? LIMIT 1",
      [normalizedEmail],
    );
    if (existing.length > 0) {
      res.status(202).json({ message: UNIFORM_REGISTER_MESSAGE });
      return;
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

    await pool.query<any>(
      `INSERT INTO users (name, email, password_hash, role, status, consent_accepted_at)
       VALUES (?, ?, ?, 'student', 'inactive', NOW())`,
      [name.trim(), normalizedEmail, passwordHash],
    );

    res.status(202).json({ message: UNIFORM_REGISTER_MESSAGE });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /api/auth/login   — Public
// ─────────────────────────────────────────────────────────────
export const login = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { email, password } = req.body;

    const { valid, errors } = validateLoginInput(email, password);
    if (!valid) {
      res.status(422).json({ error: "Validation failed.", details: errors });
      return;
    }

    const [rows] = await pool.query<any[]>(
      `SELECT u.id, u.name, u.email, u.password_hash, u.role, u.token_version, (${EFFECTIVE_STATUS_SQL}) AS status
       FROM users u WHERE u.email = ? AND u.deleted_at IS NULL LIMIT 1`,
      [todayIST(), email.trim().toLowerCase()],
    );

    if (rows.length === 0) {
      res.status(401).json({ error: "Invalid email or password." });
      return;
    }

    const user = rows[0];

    // Blacklisted users are hard-blocked from logging in
    if (user.status === "blacklisted") {
      res.status(403).json({ error: "Account has been blacklisted." });
      return;
    }

    const passwordMatch = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatch) {
      res.status(401).json({ error: "Invalid email or password." });
      return;
    }

    const payload: JwtPayload = {
      id: user.id,
      role: user.role,
      status: user.status,
      tv: Number(user.token_version ?? 0),
    };
    const token = signToken(payload);

    res.status(200).json({
      message: "Login successful.",
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        status: user.status,
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// GET /api/auth/me   — Protected (any authenticated user)
// ─────────────────────────────────────────────────────────────
export const getMe = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const [rows] = await pool.query<any[]>(
      `SELECT u.id, u.name, u.email, u.role, (${EFFECTIVE_STATUS_SQL}) AS status,
              u.credit_balance, u.created_at, u.updated_at
       FROM users u WHERE u.id = ? LIMIT 1`,
      [todayIST(), req.user!.id],
    );

    if (rows.length === 0) {
      res.status(404).json({ error: "User not found." });
      return;
    }

    res.status(200).json({ user: rows[0] });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /api/auth/register-manager   — Protected (admin only)
// ─────────────────────────────────────────────────────────────
export const registerManager = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { name, email, password } = req.body;

    const { valid, errors } = validateRegisterInput(name, email, password);
    if (!valid) {
      res.status(422).json({ error: "Validation failed.", details: errors });
      return;
    }

    const [existing] = await pool.query<any[]>(
      "SELECT id FROM users WHERE email = ? LIMIT 1",
      [email.trim().toLowerCase()],
    );
    if (existing.length > 0) {
      res
        .status(409)
        .json({ error: "An account with this email already exists." });
      return;
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

    const [result] = await pool.query<any>(
      `INSERT INTO users (name, email, password_hash, role, status)
       VALUES (?, ?, ?, 'manager', 'active')`,
      [name.trim(), email.trim().toLowerCase(), passwordHash],
    );

    res.status(201).json({
      message: "Manager account created successfully.",
      user: {
        id: result.insertId,
        name: name.trim(),
        email: email.trim().toLowerCase(),
        role: "manager" as UserRole,
        status: "active" as UserStatus,
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /api/auth/forgot-password — Public
const RESET_REQUEST_MESSAGE =
  "If an account exists for that email address, we sent a password reset link valid for 15 minutes.";
const INVALID_RESET_MESSAGE =
  "Invalid or expired reset link. Request a new link.";

async function issuePasswordReset(email: string) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // Use the account row to serialize token replacement and redemption.
    const [[account]] = await conn.query<
      (RowDataPacket & { id: number; email: string })[]
    >(
      "SELECT id, email FROM users WHERE email = ? AND deleted_at IS NULL FOR UPDATE",
      [email],
    );
    if (!account) {
      await conn.commit();
      return null;
    }

    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashResetToken(token);
    await conn.query("DELETE FROM password_resets WHERE user_id = ?", [
      account.id,
    ]);
    await conn.query(
      "INSERT INTO password_resets (user_id, token, token_hash, expires_at) VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL 15 MINUTE))",
      [account.id, tokenHash, tokenHash],
    );
    await conn.commit();
    return { email: account.email, token };
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}

async function deliverPasswordReset(
  email: string,
  resetUrl: string,
): Promise<void> {
  if (process.env.NODE_ENV !== "production") {
    console.log("Password reset link (valid for 15 minutes):", resetUrl);
    return;
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.error(
      "Password reset email is unavailable. RESEND_API_KEY is missing.",
    );
    return;
  }

  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM || "onboarding@resend.dev",
        to: [email],
        subject: "Reset your StudySpace.lib password",
        text: [
          "Use the link below to reset your StudySpace.lib password.",
          "This link is valid for 15 minutes and can be used once.",
          resetUrl,
          "If you did not request a password reset, you can ignore this email.",
        ].join("\n\n"),
      }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      console.error(
        "Resend rejected the password reset email. HTTP status:",
        response.status,
      );
    }
    await response.body?.cancel();
  } catch {
    console.error(
      "Password reset email could not be delivered through Resend.",
    );
  }
}

export const forgotPassword = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const email =
      typeof req.body?.email === "string"
        ? req.body.email.trim().toLowerCase()
        : "";
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 255) {
      const reset = await issuePasswordReset(email);
      if (reset) {
        const frontendUrl = (
          process.env.FRONTEND_URL || "http://localhost:3000"
        ).replace(/\/$/, "");
        const resetUrl = `${frontendUrl}/reset-password?token=${reset.token}`;
        // Provider latency and errors must not change the public response.
        void deliverPasswordReset(reset.email, resetUrl);
      }
    }
  } catch {
    console.error("Could not create a password reset request.");
  }
  res.status(200).json({ message: RESET_REQUEST_MESSAGE });
};

// POST /api/auth/reset-password — Public
export const resetPassword = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { token, password } = req.body ?? {};
    if (!token || typeof token !== "string") {
      res.status(422).json({ error: "token is required." });
      return;
    }
    if (typeof password !== "string" || password.length < 8) {
      res
        .status(422)
        .json({ error: "password must be at least 8 characters." });
      return;
    }

    const tokenHash = hashResetToken(token);
    const [[reset]] = await pool.query<
      (RowDataPacket & { id: number; user_id: number })[]
    >(
      "SELECT id, user_id FROM password_resets WHERE token_hash = ? AND expires_at > NOW()",
      [tokenHash],
    );
    if (!reset) {
      res.status(400).json({ error: INVALID_RESET_MESSAGE });
      return;
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      // Lock the user before the token, in the same order as the issuer.
      const [[account]] = await conn.query<RowDataPacket[]>(
        "SELECT id FROM users WHERE id = ? AND deleted_at IS NULL FOR UPDATE",
        [reset.user_id],
      );
      const [[activeToken]] = await conn.query<RowDataPacket[]>(
        "SELECT id FROM password_resets WHERE id = ? AND user_id = ? AND expires_at > NOW() FOR UPDATE",
        [reset.id, reset.user_id],
      );
      if (!account || !activeToken) {
        await conn.rollback();
        res.status(400).json({ error: INVALID_RESET_MESSAGE });
        return;
      }

      await conn.query(
        "UPDATE users SET password_hash = ?, token_version = token_version + 1, password_changed_at = NOW() WHERE id = ?",
        [passwordHash, reset.user_id],
      );
      await conn.query("DELETE FROM password_resets WHERE id = ?", [reset.id]);
      await conn.commit();
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }

    res.status(200).json({
      message:
        "Password reset successful. You can now log in with your new password.",
    });
  } catch (err) {
    next(err);
  }
};

// POST /api/auth/change-password — Protected: any authenticated account
export const changePassword = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (typeof currentPassword !== "string" || !currentPassword) {
      res.status(422).json({ error: "currentPassword is required." });
      return;
    }
    if (typeof newPassword !== "string" || newPassword.length < 8) {
      res
        .status(422)
        .json({ error: "newPassword must be at least 8 characters." });
      return;
    }
    if (newPassword === currentPassword) {
      res
        .status(422)
        .json({ error: "newPassword must be different from currentPassword." });
      return;
    }

    const [rows] = await pool.query<any[]>(
      "SELECT password_hash FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1",
      [req.user!.id],
    );
    if (!rows.length) {
      res.status(404).json({ error: "User not found." });
      return;
    }
    if (!(await bcrypt.compare(currentPassword, rows[0].password_hash))) {
      res.status(401).json({ error: "Current password is incorrect." });
      return;
    }

    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await pool.query(
      "UPDATE users SET password_hash = ?, token_version = token_version + 1, password_changed_at = NOW() WHERE id = ?",
      [passwordHash, req.user!.id],
    );
    res.status(200).json({
      message: "Password changed successfully. Please sign in again.",
    });
  } catch (err) {
    next(err);
  }
};
