import { Router } from 'express';
import {
  register,
  login,
  getMe,
  registerManager,
  forgotPassword,
  resetPassword,
  changePassword,
} from '../controllers/authController';
import { authenticate, authorizeRoles } from '../middleware/auth';
import { loginRateLimiter, forgotPasswordRateLimiter } from '../middleware/rateLimiter';

const router = Router();

// Public routes
router.post('/register', register);
router.post('/login', loginRateLimiter, login);
router.post('/forgot-password', forgotPasswordRateLimiter, forgotPassword);
router.post('/reset-password', resetPassword);

// Protected: any authenticated user
router.get('/me', authenticate, getMe);
router.post('/change-password', authenticate, changePassword);

// Protected: admin only
router.post(
  '/register-manager',
  authenticate,
  authorizeRoles('admin'),
  registerManager,
);

export default router;
