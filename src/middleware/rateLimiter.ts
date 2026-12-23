import { Request, Response, NextFunction } from "express";

/**
 * P3: Pluggable rate-limit store interface so deployments with REDIS_URL can
 * swap in a Redis-backed implementation without changing route middleware.
 */
export interface RateLimitStore {
  checkAndHit(
    keys: string[],
    windowMs: number,
    max: number,
  ): { allowed: boolean; retryAfterMs: number };
}

export class MemorySlidingWindowStore implements RateLimitStore {
  private readonly store = new Map<string, number[]>();
  private readonly cleanupInterval: NodeJS.Timeout;

  constructor(cleanupMs = 60_000) {
    this.cleanupInterval = setInterval(() => {
      const cutoff = Date.now() - Math.max(cleanupMs, 15 * 60 * 1000);
      for (const [key, timestamps] of this.store.entries()) {
        const valid = timestamps.filter((ts) => ts > cutoff);
        if (valid.length === 0) {
          this.store.delete(key);
        } else {
          this.store.set(key, valid);
        }
      }
    }, cleanupMs);
    this.cleanupInterval.unref();
  }

  checkAndHit(
    rawKeys: string[],
    windowMs: number,
    max: number,
  ): { allowed: boolean; retryAfterMs: number } {
    const now = Date.now();
    const cutoff = now - windowMs;
    const uniqueKeys = Array.from(new Set(rawKeys.filter(Boolean)));

    let longestRetryMs = 0;
    for (const key of uniqueKeys) {
      const recent = (this.store.get(key) ?? []).filter((ts) => ts > cutoff);
      this.store.set(key, recent);
      if (recent.length >= max) {
        const retryMs = recent[0] + windowMs - now;
        if (retryMs > longestRetryMs) longestRetryMs = retryMs;
      }
    }

    if (longestRetryMs > 0) {
      return { allowed: false, retryAfterMs: longestRetryMs };
    }

    for (const key of uniqueKeys) {
      const recent = this.store.get(key) ?? [];
      recent.push(now);
      this.store.set(key, recent);
    }

    return { allowed: true, retryAfterMs: 0 };
  }
}

interface RateLimitOptions {
  windowMs: number;
  max: number;
  message: string;
  keyGenerator: (req: Request) => string[];
  store?: RateLimitStore;
}

export function createRateLimiter(options: RateLimitOptions) {
  const { windowMs, max, message, keyGenerator } = options;
  const store =
    options.store ?? new MemorySlidingWindowStore(Math.min(windowMs, 60_000));

  return (req: Request, res: Response, next: NextFunction): void => {
    const result = store.checkAndHit(keyGenerator(req), windowMs, max);
    if (!result.allowed) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil(result.retryAfterMs / 1000),
      );
      res.set("Retry-After", String(retryAfterSeconds));
      res.status(429).json({ message });
      return;
    }
    next();
  };
}

function getClientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || "unknown";
}

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;

export const loginRateLimiter = createRateLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: 10,
  message:
    "Too many login attempts from this IP. Please try again in 15 minutes.",
  keyGenerator: (req) => [`login:ip:${getClientIp(req)}`],
});

export const registerRateLimiter = createRateLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: 5,
  message:
    "Too many registration attempts from this IP. Please try again in 15 minutes.",
  keyGenerator: (req) => [`register:ip:${getClientIp(req)}`],
});

export const forgotPasswordRateLimiter = createRateLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: 3,
  message: "Too many password reset requests. Please try again in 15 minutes.",
  keyGenerator: (req) => {
    const keys = [`forgot:ip:${getClientIp(req)}`];
    const email =
      typeof req.body?.email === "string"
        ? req.body.email.trim().toLowerCase()
        : "";
    if (email) {
      keys.push(`forgot:email:${email}`);
    }
    return keys;
  },
});
