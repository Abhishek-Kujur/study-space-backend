import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import pool from '../db';
import { JwtPayload, UserRole, UserStatus } from '../types';

const BCRYPT_ROUNDS = 12;

// ── Helper: sign a JWT ────────────────────────────────────────
const signToken = (payload: JwtPayload): string =>
  jwt.sign(payload, process.env.JWT_SECRET as string, {
    expiresIn: (process.env.JWT_EXPIRES_IN as string) || '7d',
  } as jwt.SignOptions);

// ── Helper: manual field validation ──────────────────────────
interface ValidationResult {
  valid: boolean;
  errors: string[];
}

const validateRegisterInput = (
  name: unknown,
  email: unknown,
  password: unknown
): ValidationResult => {
  const errors: string[] = [];

  if (!name || typeof name !== 'string' || name.trim().length < 2) {
    errors.push('name must be at least 2 characters.');
  }
  if (!email || typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.push('A valid email is required.');
  }
  if (!password || typeof password !== 'string' || password.length < 8) {
    errors.push('password must be at least 8 characters.');
  }

  return { valid: errors.length === 0, errors };
};

const validateLoginInput = (
  email: unknown,
  password: unknown
): ValidationResult => {
  const errors: string[] = [];
  if (!email || typeof email !== 'string') errors.push('email is required.');
  if (!password || typeof password !== 'string') errors.push('password is required.');
  return { valid: errors.length === 0, errors };
};

// ─────────────────────────────────────────────────────────────
// POST /api/auth/register   — Public (Student self-registration)
// ─────────────────────────────────────────────────────────────
export const register = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { name, email, password } = req.body;

    const { valid, errors } = validateRegisterInput(name, email, password);
    if (!valid) {
      res.status(422).json({ error: 'Validation failed.', details: errors });
      return;
    }

    // Check email uniqueness
    const [existing] = await pool.query<any[]>(
      'SELECT id FROM users WHERE email = ? LIMIT 1',
      [email.trim().toLowerCase()]
    );
    if (existing.length > 0) {
      res.status(409).json({ error: 'An account with this email already exists.' });
      return;
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

    const [result] = await pool.query<any>(
      `INSERT INTO users (name, email, password_hash, role, status)
       VALUES (?, ?, ?, 'student', 'inactive')`,
      [name.trim(), email.trim().toLowerCase(), passwordHash]
    );

    const newUser = {
      id: result.insertId,
      name: name.trim(),
      email: email.trim().toLowerCase(),
      role: 'student' as UserRole,
      status: 'inactive' as UserStatus,
    };

    const token = signToken({ id: newUser.id, role: newUser.role, status: newUser.status });

    res.status(201).json({
      message: 'Registration successful. Your account is pending activation.',
      token,
      user: newUser,
    });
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
  next: NextFunction
): Promise<void> => {
  try {
    const { email, password } = req.body;

    const { valid, errors } = validateLoginInput(email, password);
    if (!valid) {
      res.status(422).json({ error: 'Validation failed.', details: errors });
      return;
    }

    const [rows] = await pool.query<any[]>(
      `SELECT id, name, email, password_hash, role, status
       FROM users WHERE email = ? AND deleted_at IS NULL LIMIT 1`,
      [email.trim().toLowerCase()]
    );

    if (rows.length === 0) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    const user = rows[0];

    // Blacklisted users are hard-blocked from logging in
    if (user.status === 'blacklisted') {
      res.status(403).json({ error: 'Account has been blacklisted.' });
      return;
    }

    const passwordMatch = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatch) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    const payload: JwtPayload = { id: user.id, role: user.role, status: user.status };
    const token = signToken(payload);

    res.status(200).json({
      message: 'Login successful.',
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
  next: NextFunction
): Promise<void> => {
  try {
    const [rows] = await pool.query<any[]>(
      `SELECT id, name, email, role, status, credit_balance, created_at, updated_at
       FROM users WHERE id = ? LIMIT 1`,
      [req.user!.id]
    );

    if (rows.length === 0) {
      res.status(404).json({ error: 'User not found.' });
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
  next: NextFunction
): Promise<void> => {
  try {
    const { name, email, password } = req.body;

    const { valid, errors } = validateRegisterInput(name, email, password);
    if (!valid) {
      res.status(422).json({ error: 'Validation failed.', details: errors });
      return;
    }

    const [existing] = await pool.query<any[]>(
      'SELECT id FROM users WHERE email = ? LIMIT 1',
      [email.trim().toLowerCase()]
    );
    if (existing.length > 0) {
      res.status(409).json({ error: 'An account with this email already exists.' });
      return;
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

    const [result] = await pool.query<any>(
      `INSERT INTO users (name, email, password_hash, role, status)
       VALUES (?, ?, ?, 'manager', 'active')`,
      [name.trim(), email.trim().toLowerCase(), passwordHash]
    );

    res.status(201).json({
      message: 'Manager account created successfully.',
      user: {
        id: result.insertId,
        name: name.trim(),
        email: email.trim().toLowerCase(),
        role: 'manager' as UserRole,
        status: 'active' as UserStatus,
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /api/auth/forgot-password   — Public
// Generates a 1-hour token, saves in password_resets, logs link
// ─────────────────────────────────────────────────────────────
export const forgotPassword = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { email } = req.body;
    // Always return 200 regardless of whether the email exists (security best practice)
    const [rows] = typeof email === 'string' && email.trim()
      ? await pool.query<any[]>(
          'SELECT id FROM users WHERE email = ? AND deleted_at IS NULL LIMIT 1',
          [email.trim().toLowerCase()]
        )
      : [[]];

    if (rows.length > 0) {
      const userId = rows[0].id;
      const token = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour from now

      // Delete any existing tokens for this user
      await pool.query('DELETE FROM password_resets WHERE user_id = ?', [userId]);

      // Insert new token
      await pool.query(
        'INSERT INTO password_resets (user_id, token, expires_at) VALUES (?, ?, ?)',
        [userId, token, expiresAt]
      );

      // Log the link to backend console (no SMTP in dev)
      console.log('────────────────────────────────────────────');
      console.log('🔑 Password Reset Link:');
      console.log(`   http://localhost:3000/reset-password?token=${token}`);
      console.log('────────────────────────────────────────────');
    }

    res.status(200).json({
      message: 'If an account with that email exists, a password reset link has been generated. Check the backend console.',
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /api/auth/reset-password   — Public
// Verifies token & expiry, updates password_hash, deletes token
// ─────────────────────────────────────────────────────────────
export const resetPassword = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { token, password } = req.body;

    if (!token || typeof token !== 'string') {
      res.status(422).json({ error: 'token is required.' });
      return;
    }
    if (!password || typeof password !== 'string' || password.length < 8) {
      res.status(422).json({ error: 'password must be at least 8 characters.' });
      return;
    }

    // Look up the token
    const [rows] = await pool.query<any[]>(
      'SELECT id, user_id, expires_at FROM password_resets WHERE token = ? LIMIT 1',
      [token]
    );

    if (rows.length === 0) {
      res.status(400).json({ error: 'Invalid or expired reset token.' });
      return;
    }

    const resetRow = rows[0];
    const now = new Date();

    if (new Date(resetRow.expires_at) < now) {
      // Token expired — delete it
      await pool.query('DELETE FROM password_resets WHERE id = ?', [resetRow.id]);
      res.status(400).json({ error: 'Invalid or expired reset token.' });
      return;
    }

    // Hash the new password
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

    // Update the user's password
    await pool.query(
      'UPDATE users SET password_hash = ? WHERE id = ?',
      [passwordHash, resetRow.user_id]
    );

    // Delete the used token
    await pool.query('DELETE FROM password_resets WHERE id = ?', [resetRow.id]);

    res.status(200).json({ message: 'Password reset successful. You can now log in with your new password.' });
  } catch (err) {
    next(err);
  }
};

// POST /api/auth/change-password — Protected: any authenticated account
export const changePassword = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (typeof currentPassword !== 'string' || !currentPassword) {
      res.status(422).json({ error: 'currentPassword is required.' });
      return;
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      res.status(422).json({ error: 'newPassword must be at least 8 characters.' });
      return;
    }
    if (newPassword === currentPassword) {
      res.status(422).json({ error: 'newPassword must be different from currentPassword.' });
      return;
    }

    const [rows] = await pool.query<any[]>(
      'SELECT password_hash FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1',
      [req.user!.id]
    );
    if (!rows.length) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }
    if (!(await bcrypt.compare(currentPassword, rows[0].password_hash))) {
      res.status(401).json({ error: 'Current password is incorrect.' });
      return;
    }

    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, req.user!.id]);
    res.status(200).json({ message: 'Password changed successfully.' });
  } catch (err) {
    next(err);
  }
};
