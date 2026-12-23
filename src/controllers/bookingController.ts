import { Request, Response, NextFunction } from "express";
import { AppError } from "../utils/AppError";
import { bookingService } from "../services/BookingService";

function handleError(err: unknown, res: Response, next: NextFunction): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json(err.body ?? { error: err.message });
    return;
  }
  next(err);
}

// POST /api/bookings — Protected: student only
export const createBooking = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const result = await bookingService.createBooking(
      req.user!.id,
      req.body ?? {},
    );
    res.status(201).json(result);
  } catch (err) {
    handleError(err, res, next);
  }
};

// GET /api/bookings/my — Protected: student only
export const getMyBookings = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const result = await bookingService.getMyBookings(req.user!.id);
    res.status(200).json(result);
  } catch (err) {
    handleError(err, res, next);
  }
};

// GET /api/bookings — Protected: manager/admin (paginated P2)
export const getAllBookings = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const result = await bookingService.getAllBookings(req.query);
    res.status(200).json(result);
  } catch (err) {
    handleError(err, res, next);
  }
};

// POST /api/bookings/:id/reassign — Protected: manager/admin
export const reassignBooking = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const result = await bookingService.reassignBooking(
      Number(req.params.id),
      req.body?.new_seat_id,
    );
    res.status(200).json(result);
  } catch (err) {
    handleError(err, res, next);
  }
};

// POST /api/bookings/:id/change-seat — Protected: student owner only
export const changeBookingSeat = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const result = await bookingService.changeBookingSeat(
      req.user!.id,
      Number(req.params.id),
      req.body?.new_seat_id,
    );
    res.status(200).json(result);
  } catch (err) {
    handleError(err, res, next);
  }
};
