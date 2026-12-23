// UX4: Automated pass renewal reminders (3 days and 1 day before end_date).
// Run via cron: npx tsx src/scripts/send-renewal-reminders.ts
import type { RowDataPacket } from "mysql2/promise";
import pool from "../db";
import { todayIST } from "../utils/dateHelpers";
import { logger } from "../utils/logger";

const REMINDER_OFFSETS = [3, 1] as const;

async function sendOptionalEmail(
  to: string,
  subject: string,
  text: string,
): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) return;
  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM || "onboarding@resend.dev",
        to: [to],
        subject,
        text,
      }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    logger.warn("renewal_reminder_email_failed", { to });
  }
}

async function run(): Promise<void> {
  const today = todayIST();
  let sentCount = 0;

  const [[adminRow]] = await pool.query<RowDataPacket[]>(
    "SELECT id FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1",
  );
  const senderId = adminRow ? Number(adminRow.id) : null;

  for (const daysBefore of REMINDER_OFFSETS) {
    const [subs] = await pool.query<RowDataPacket[]>(
      `SELECT s.id, s.user_id, u.email, u.name,
              DATE_FORMAT(s.end_date, '%Y-%m-%d') AS end_date,
              st.seat_identifier
       FROM subscriptions s
       JOIN users u ON u.id = s.user_id
       JOIN seats st ON st.id = s.seat_id
       LEFT JOIN renewal_reminders_sent r
         ON r.subscription_id = s.id AND r.days_before = ?
       WHERE s.payment_status = 'completed'
         AND u.deleted_at IS NULL
         AND r.id IS NULL
         AND DATEDIFF(s.end_date, ?) = ?`,
      [daysBefore, today, daysBefore],
    );

    for (const sub of subs) {
      const title = `Your pass expires in ${daysBefore} day${daysBefore === 1 ? "" : "s"}`;
      const content = `Hi ${sub.name}, your study pass for cubicle ${sub.seat_identifier} ends on ${sub.end_date}. Renew early to keep your seat.`;

      if (senderId) {
        await pool.query(
          "INSERT INTO notices (title, content, target_user_id, created_by) VALUES (?, ?, ?, ?)",
          [title, content, sub.user_id, senderId],
        );
      }

      await sendOptionalEmail(
        String(sub.email),
        `StudySpace: ${title}`,
        content,
      );

      await pool.query(
        "INSERT IGNORE INTO renewal_reminders_sent (subscription_id, days_before) VALUES (?, ?)",
        [sub.id, daysBefore],
      );
      sentCount += 1;
    }
  }

  logger.info("renewal_reminders_complete", { sent_count: sentCount, today });
  await pool.end();
}

run().catch((err) => {
  logger.error("renewal_reminders_failed", { error: err?.message });
  process.exit(1);
});
