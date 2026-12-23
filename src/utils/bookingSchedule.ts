import type { Pool, RowDataPacket } from "mysql2/promise";

const ACTIVE_DAYS = { daily: 1, weekly: 7, monthly: 30 } as const;
export type Duration = keyof typeof ACTIVE_DAYS;

export function isDuration(value: unknown): value is Duration {
  return value === "daily" || value === "weekly" || value === "monthly";
}

/** Returns null when the selected start date is closed. */
export async function calculateBookingSchedule(
  db: Pick<Pool, "query">,
  startDate: string,
  duration: Duration,
  lockClosures = false,
) {
  // A booking takes a shared locking read inside its transaction so closure
  // creation cannot add a date to this schedule before the booking commits.
  const [rows] = await db.query<(RowDataPacket & { date_key: string })[]>(
    `SELECT DATE_FORMAT(closure_date, '%Y-%m-%d') AS date_key
     FROM library_closures WHERE closure_date >= ?
     ${lockClosures ? "LOCK IN SHARE MODE" : ""}`,
    [startDate],
  );
  const closures = new Set(rows.map((row) => row.date_key));
  if (closures.has(startDate)) return null;

  const activeDays = ACTIVE_DAYS[duration];
  const allocationDates: string[] = [];
  let closedDaysSkipped = 0;
  const day = new Date(`${startDate}T00:00:00Z`);
  while (allocationDates.length < activeDays) {
    const date = day.toISOString().slice(0, 10);
    if (closures.has(date)) closedDaysSkipped++;
    else allocationDates.push(date);
    day.setUTCDate(day.getUTCDate() + 1);
  }

  return {
    allocationDates,
    endDate: allocationDates[allocationDates.length - 1],
    activeDays,
    closedDaysSkipped,
  };
}
