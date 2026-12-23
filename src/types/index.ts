import { Request } from "express";

// Roles that exist in the system
export type UserRole = "admin" | "manager" | "student";

// Status a user account can have
export type UserStatus = "active" | "inactive" | "blacklisted";

// Shape of the JWT payload (what we sign & decode)
export interface JwtPayload {
  id: number;
  role: UserRole;
  status: UserStatus;
  tv?: number;
}

// Augment Express Request so req.user is typed everywhere
declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
    }
  }
}
