import type { PoolConnection, ResultSetHeader } from "mysql2/promise";
import { expandShiftToSubSlots, type Shift } from "./shiftService";

/**
 * A5: Single locked helper to write synchronized rows into both
 * `seat_allocations` and `seat_slot_allocations` (D4 DB-level overlap guard).
 */
export async function insertSeatAllocations(
  conn: PoolConnection,
  seatId: number,
  subscriptionId: number,
  dates: string[],
  shift: Shift,
): Promise<void> {
  if (dates.length === 0) return;

  const allocationRows = dates.map((date) => [
    seatId,
    subscriptionId,
    date,
    shift,
  ]);
  await conn.query<ResultSetHeader>(
    `INSERT INTO seat_allocations (seat_id, subscription_id, allocation_date, shift)
     VALUES ?`,
    [allocationRows],
  );

  const subSlots = expandShiftToSubSlots(shift);
  const slotRows = dates.flatMap((date) =>
    subSlots.map((subSlot) => [seatId, subscriptionId, date, subSlot]),
  );
  await conn.query<ResultSetHeader>(
    `INSERT INTO seat_slot_allocations (seat_id, subscription_id, allocation_date, sub_slot)
     VALUES ?`,
    [slotRows],
  );
}

/**
 * Removes all seat and sub-slot allocations for a subscription (used on hold expiry).
 */
export async function releaseSubscriptionAllocations(
  conn: PoolConnection,
  subscriptionId: number,
): Promise<void> {
  await conn.query(
    "DELETE FROM seat_slot_allocations WHERE subscription_id = ?",
    [subscriptionId],
  );
  await conn.query("DELETE FROM seat_allocations WHERE subscription_id = ?", [
    subscriptionId,
  ]);
}
