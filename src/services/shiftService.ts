import type { Duration } from "../utils/bookingSchedule";

export const VALID_SHIFTS = ["full", "first_half", "second_half"] as const;
export type Shift = (typeof VALID_SHIFTS)[number];

/**
 * A5: Single source of truth for shift overlap rules.
 */
export function conflictingShifts(shift: Shift): string[] {
  switch (shift) {
    case "full":
      return ["full", "first_half", "second_half"];
    case "first_half":
      return ["full", "first_half"];
    case "second_half":
      return ["full", "second_half"];
  }
}

export function expandShiftToSubSlots(
  shift: Shift,
): Array<"first_half" | "second_half"> {
  return shift === "full" ? ["first_half", "second_half"] : [shift];
}

export type StudentAllocation = {
  allocation_date: string;
  shift: Shift;
  subscription_id: number;
  seat_identifier: string;
  start_date: string;
  end_date: string;
};

export function findStudentConflict(
  dates: string[],
  allocations: StudentAllocation[],
  requestedShift: Shift,
  duration: Duration,
) {
  const allocationsByDate = new Map<string, StudentAllocation[]>();
  for (const allocation of allocations) {
    const existing = allocationsByDate.get(allocation.allocation_date) ?? [];
    existing.push(allocation);
    allocationsByDate.set(allocation.allocation_date, existing);
  }

  const occupiedDays = dates.flatMap((date) => {
    const passes = allocationsByDate.get(date);
    return passes ? [{ allocation_date: date, passes }] : [];
  });
  const fullDay = occupiedDays.find(
    ({ passes }) =>
      passes.some((pass) => pass.shift === "full") ||
      (passes.some((pass) => pass.shift === "first_half") &&
        passes.some((pass) => pass.shift === "second_half")),
  );
  if (fullDay) {
    return {
      error: "You already have full-day coverage on this date.",
      conflict: fullDay,
    };
  }
  if (requestedShift !== "full") {
    const duplicate = occupiedDays.find(({ passes }) =>
      passes.some((pass) => pass.shift === requestedShift),
    );
    if (duplicate) {
      return {
        error:
          "You already have a booking for this shift on overlapping dates. You can only add the complementary half-shift or non-overlapping dates.",
        conflict: duplicate,
      };
    }
  } else if (duration !== "daily" && occupiedDays.length > 0) {
    return {
      error:
        "A Weekly or Monthly Full Day pass cannot overlap an existing active subscription. Book non-overlapping dates or add the complementary half-shift instead.",
      conflict: occupiedDays[0],
    };
  }

  return null;
}
