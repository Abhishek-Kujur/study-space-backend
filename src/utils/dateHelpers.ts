// src/utils/dateHelpers.ts
// Pure helpers for date range generation and validation.
// No external dependencies.

/**
 * Returns an array of 'YYYY-MM-DD' strings for every calendar day
 * from startDate to endDate, inclusive.
 * Throws if endDate < startDate or the range exceeds 366 days.
 */
export function expandDateRange(startDate: string, endDate: string): string[] {
  const start = new Date(`${startDate}T00:00:00Z`);
  const end   = new Date(`${endDate}T00:00:00Z`);

  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    throw new Error('Invalid date format. Use YYYY-MM-DD.');
  }
  if (end < start) {
    throw new Error('end_date must be on or after start_date.');
  }

  const msPerDay = 86_400_000;
  const days = Math.round((end.getTime() - start.getTime()) / msPerDay) + 1;

  if (days > 366) {
    throw new Error('Date range cannot exceed 366 days.');
  }

  const dates: string[] = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(start.getTime() + i * msPerDay);
    dates.push(d.toISOString().slice(0, 10)); // 'YYYY-MM-DD'
  }
  return dates;
}

/**
 * Validates that a string is a well-formed YYYY-MM-DD date.
 */
export function isValidDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/**
 * Returns today's date as 'YYYY-MM-DD' in UTC.
 */
export function todayUTC(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Returns today's date as 'YYYY-MM-DD' in IST (Asia/Kolkata).
 */
export function todayIST(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}
