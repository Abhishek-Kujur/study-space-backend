import { Request, Response, NextFunction } from "express";
import type { RowDataPacket } from "mysql2/promise";
import pool from "../db";
import { isValidDate, todayIST } from "../utils/dateHelpers";

/**
 * Escapes a single cell for RFC-4180 CSV and neutralizes spreadsheet formula injection.
 */
export function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? "" : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function toCsv(headers: string[], rows: Array<Array<unknown>>): string {
  const lines = [headers.map(escapeCsvCell).join(",")];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

/**
 * UX4: GET /api/reports/summary?start_date=&end_date=&format=json|csv
 * Manager/Admin revenue, occupancy, payout & attendance summary.
 */
export const getReportsSummary = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const today = todayIST();
    const startDate =
      typeof req.query.start_date === "string" ? req.query.start_date : today;
    const endDate =
      typeof req.query.end_date === "string" ? req.query.end_date : today;
    const format = req.query.format === "csv" ? "csv" : "json";

    if (
      !isValidDate(startDate) ||
      !isValidDate(endDate) ||
      endDate < startDate
    ) {
      res.status(422).json({
        error: "Provide valid start_date and end_date (end >= start).",
      });
      return;
    }

    const [[revRow], [seatRow], [allocRow], [payoutRows], [attRow]] =
      await Promise.all([
        pool.query<RowDataPacket[]>(
          `SELECT COUNT(*) AS paid_bookings,
                COALESCE(SUM(amount_paid), 0) AS total_revenue,
                COUNT(DISTINCT user_id) AS unique_students
         FROM subscriptions
         WHERE payment_status = 'completed'
           AND DATE(created_at) BETWEEN ? AND ?`,
          [startDate, endDate],
        ),
        pool.query<RowDataPacket[]>(
          "SELECT COUNT(*) AS operational_seats FROM seats WHERE is_operational = TRUE",
        ),
        pool.query<RowDataPacket[]>(
          `SELECT COUNT(*) AS allocated_slots
         FROM seat_allocations
         WHERE allocation_date BETWEEN ? AND ?`,
          [startDate, endDate],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT status, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total_amount
         FROM wallet_transactions
         WHERE type = 'refund_payout'
           AND DATE(created_at) BETWEEN ? AND ?
         GROUP BY status`,
          [startDate, endDate],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT COUNT(*) AS check_ins
         FROM attendance_logs
         WHERE DATE(check_in_at) BETWEEN ? AND ?`,
          [startDate, endDate],
        ),
      ]);

    const days =
      Math.round(
        (new Date(`${endDate}T00:00:00Z`).getTime() -
          new Date(`${startDate}T00:00:00Z`).getTime()) /
          86_400_000,
      ) + 1;
    const operationalSeats = Number(seatRow[0]?.operational_seats ?? 0);
    const allocatedSlots = Number(allocRow[0]?.allocated_slots ?? 0);
    const occupancyPercent =
      operationalSeats > 0 && days > 0
        ? Math.round((allocatedSlots / (operationalSeats * days)) * 10000) / 100
        : 0;

    const payouts = {
      pending_payout: 0,
      completed: 0,
      rejected: 0,
    };
    for (const row of payoutRows) {
      const key = String(row.status) as keyof typeof payouts;
      if (key in payouts) payouts[key] = Number(row.total_amount ?? 0);
    }

    const summary = {
      period: { start_date: startDate, end_date: endDate, days },
      revenue: {
        total_revenue: Number(revRow[0]?.total_revenue ?? 0),
        paid_bookings: Number(revRow[0]?.paid_bookings ?? 0),
        unique_students: Number(revRow[0]?.unique_students ?? 0),
      },
      occupancy: {
        operational_seats: operationalSeats,
        allocated_slots: allocatedSlots,
        occupancy_percent: occupancyPercent,
      },
      payouts,
      attendance: {
        total_check_ins: Number(attRow[0]?.check_ins ?? 0),
      },
    };

    if (format === "csv") {
      const csv = toCsv(
        ["metric", "value"],
        [
          ["start_date", startDate],
          ["end_date", endDate],
          ["total_revenue", summary.revenue.total_revenue],
          ["paid_bookings", summary.revenue.paid_bookings],
          ["unique_students", summary.revenue.unique_students],
          ["operational_seats", summary.occupancy.operational_seats],
          ["allocated_slots", summary.occupancy.allocated_slots],
          ["occupancy_percent", summary.occupancy.occupancy_percent],
          ["payouts_pending", summary.payouts.pending_payout],
          ["payouts_completed", summary.payouts.completed],
          ["payouts_rejected", summary.payouts.rejected],
          ["total_check_ins", summary.attendance.total_check_ins],
        ],
      );
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="studyspace-report-${startDate}-to-${endDate}.csv"`,
      );
      res.status(200).send(csv);
      return;
    }

    res.status(200).json(summary);
  } catch (err) {
    next(err);
  }
};
