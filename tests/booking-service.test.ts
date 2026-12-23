import { describe, expect, it, vi } from "vitest";
import { AppError } from "../src/utils/AppError";
import { BookingService } from "../src/services/BookingService";

describe("AppError & BookingService Unit Tests", () => {
  it("AppError stores statusCode, message, and optional body", () => {
    const err = new AppError(409, "Conflict", {
      error: "Conflict",
      conflict: { date: "2027-01-01" },
    });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(AppError);
    expect(err.statusCode).toBe(409);
    expect(err.message).toBe("Conflict");
    expect(err.body).toEqual({
      error: "Conflict",
      conflict: { date: "2027-01-01" },
    });
  });

  it("BookingService.mapConcurrencyError maps lock/duplicate errors to 409", () => {
    const service = new BookingService();
    expect(
      service.mapConcurrencyError({ code: "ER_LOCK_DEADLOCK" })?.statusCode,
    ).toBe(409);
    expect(
      service.mapConcurrencyError({ code: "ER_LOCK_WAIT_TIMEOUT" })?.statusCode,
    ).toBe(409);
    expect(
      service.mapConcurrencyError({ code: "ER_DUP_ENTRY" })?.statusCode,
    ).toBe(409);
    expect(service.mapConcurrencyError({ code: "ER_OTHER" })).toBeNull();
  });

  it("BookingService.moveSubscriptionSeat rejects non-owner student with 403", async () => {
    const service = new BookingService();
    const conn = {
      query: vi
        .fn()
        .mockResolvedValueOnce([
          [{ id: 10, user_id: 99, seat_id: 1, shift: "full" }],
        ]),
    };

    await expect(
      service.moveSubscriptionSeat(conn as any, 10, 2, {
        requireCompletedAndActive: false,
        ownerId: 42,
        sameSeatMessage: "Same seat",
        notFoundSeatMessage: "Not found",
        notOperationalMessage: "Offline",
        noFutureAllocationsMessage: "None",
        conflictMessage: "Conflict",
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("BookingService.moveSubscriptionSeat rejects moving to the same seat with 400", async () => {
    const service = new BookingService();
    const conn = {
      query: vi
        .fn()
        .mockResolvedValueOnce([
          [{ id: 10, user_id: 42, seat_id: 5, shift: "full" }],
        ]),
    };

    await expect(
      service.moveSubscriptionSeat(conn as any, 10, 5, {
        requireCompletedAndActive: false,
        ownerId: 42,
        sameSeatMessage: "Already assigned",
        notFoundSeatMessage: "Not found",
        notOperationalMessage: "Offline",
        noFutureAllocationsMessage: "None",
        conflictMessage: "Conflict",
      }),
    ).rejects.toMatchObject({ statusCode: 400, message: "Already assigned" });
  });
});
