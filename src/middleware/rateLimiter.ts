import { Request, Response, NextFunction } from 'express';

interface RateLimitOptions {
  windowMs: number;
  max: number;
  message: string;
  keyGenerator: (req: Request) => string[];
}

/**
 * Dependency-free sliding-window in-memory rate limiter with periodic
 * cleanup of expired buckets to keep memory bounded.
 */
export function createRateLimiter(options: RateLimitOptions) {
  const { windowMs, max, message, keyGenerator } = options;
  const store = new Map<string, number[]>();

  const cleanupInterval = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of store.entries()) {
      const valid = timestamps.filter((ts) => ts > cutoff);
      if (valid.length === 0) {
        store.delete(key);
      } else {
        store.set(key, valid);
      }
    }
  }, Math.min(windowMs, 60_000));

  cleanupInterval.unref();

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const cutoff = now - windowMs;
    const rawKeys = keyGenerator(req).filter((k) => Boolean(k));
    const uniqueKeys = Array.from(new Set(rawKeys));

    let longestRetryMs = 0;

    for (const key of uniqueKeys) {
      const recent = (store.get(key) ?? []).filter((ts) => ts > cutoff);
      store.set(key, recent);
      if (recent.length >= max) {
        const retryMs = recent[0] + windowMs - now;
        if (retryMs > longestRetryMs) longestRetryMs = retryMs;
      }
    }

    if (longestRetryMs > 0) {
      const retryAfterSeconds = Math.max(1, Math.ceil(longestRetryMs / 1000));
      res.set('Retry-After', String(retryAfterSeconds));
      res.status(429).json({ message });
      return;
    }

    for (const key of uniqueKeys) {
      const recent = store.get(key) ?? [];
      recent.push(now);
      store.set(key, recent);
    }

    next();
  };
}

function getClientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;

export const loginRateLimiter = createRateLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: 10,
  message: 'Too many login attempts from this IP. Please try again in 15 minutes.',
  keyGenerator: (req) => [`login:ip:${getClientIp(req)}`],
});

export const forgotPasswordRateLimiter = createRateLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: 3,
  message: 'Too many password reset requests. Please try again in 15 minutes.',
  keyGenerator: (req) => {
    const keys = [`forgot:ip:${getClientIp(req)}`];
    const email =
      typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (email) {
      keys.push(`forgot:email:${email}`);
    }
    return keys;
  },
});
