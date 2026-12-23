import bcrypt from "bcrypt";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import pool from "../db";

const PASSWORD = "Password@123";
const BCRYPT_ROUNDS = 12;
const DEMO_DOMAIN = "@demo.library.com";
type Shift = "full" | "first_half" | "second_half";
type Plan = {
  id: number;
  duration_type: "daily" | "weekly" | "monthly";
  shift_type: Shift;
  price: number;
};
type Seat = {
  id: number;
  seat_identifier: string;
  is_operational: number | boolean;
};

const dateAt = (base: string, offset: number): string => {
  const date = new Date(`${base}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
};

const durationDays = (plan: Plan): number =>
  plan.duration_type === "daily" ? 1 : plan.duration_type === "weekly" ? 7 : 30;

const conflicts = (requested: Shift, occupied: Shift): boolean =>
  requested === "full" || occupied === "full" || requested === occupied;

async function run(): Promise<void> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [todayRows] = await connection.query<RowDataPacket[]>(
      "SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today",
    );
    const today = String(todayRows[0].today);

    // Remove only data owned by this script's demo namespace; real accounts and records remain untouched.
    const [demoUsers] = await connection.query<
      (RowDataPacket & { id: number })[]
    >("SELECT id FROM users WHERE email LIKE ?", [`%${DEMO_DOMAIN}`]);
    const oldIds = demoUsers.map((row) => row.id);
    if (oldIds.length) {
      await connection.query(
        "DELETE FROM library_closures WHERE created_by IN (?)",
        [oldIds],
      );
      await connection.query(
        "DELETE FROM notices WHERE created_by IN (?) OR target_user_id IN (?)",
        [oldIds, oldIds],
      );
      await connection.query(
        "DELETE FROM maintenance_requests WHERE user_id IN (?)",
        [oldIds],
      );
      await connection.query(
        "DELETE FROM wallet_transactions WHERE user_id IN (?)",
        [oldIds],
      );
      await connection.query(
        "DELETE FROM password_resets WHERE user_id IN (?)",
        [oldIds],
      );
      await connection.query("DELETE FROM subscriptions WHERE user_id IN (?)", [
        oldIds,
      ]);
      await connection.query("DELETE FROM users WHERE id IN (?)", [oldIds]);
    }

    const closureDates = [-4, -2, 15, 35].map((offset) =>
      dateAt(today, offset),
    );
    const [conflictingClosures] = await connection.query<RowDataPacket[]>(
      "SELECT closure_date FROM library_closures WHERE closure_date IN (?)",
      [closureDates],
    );
    if (conflictingClosures.length) {
      throw new Error(
        `Demo closure dates conflict with existing closure records: ${conflictingClosures.map((r) => r.closure_date).join(", ")}`,
      );
    }
    const [closureAllocations] = await connection.query<RowDataPacket[]>(
      "SELECT allocation_date FROM seat_allocations WHERE allocation_date IN (?) LIMIT 1",
      [closureDates],
    );
    if (closureAllocations.length) {
      throw new Error(
        `A real seat allocation already exists on demo closure date ${closureAllocations[0].allocation_date}; refusing to overwrite it.`,
      );
    }

    const [seatRows] = await connection.query<(RowDataPacket & Seat)[]>(
      "SELECT id, seat_identifier, is_operational FROM seats WHERE seat_identifier IN (?) ORDER BY id",
      [Array.from({ length: 20 }, (_, i) => `C${i + 1}`)],
    );
    if (seatRows.length !== 20)
      throw new Error("Expected seeded cubicles C1-C20; run db:seed first.");
    const seats = seatRows;
    const [planRows] = await connection.query<(RowDataPacket & Plan)[]>(
      "SELECT id, duration_type, shift_type, price FROM pricing_plans WHERE is_active = TRUE",
    );
    const plans = planRows;
    const planFor = (duration: Plan["duration_type"], shift: Shift): Plan => {
      const plan = plans.find(
        (item) => item.duration_type === duration && item.shift_type === shift,
      );
      if (!plan)
        throw new Error(
          `Missing active ${duration}/${shift} pricing plan; run db:seed first.`,
        );
      return plan;
    };

    const [realAllocations] = await connection.query<RowDataPacket[]>(
      `SELECT seat_id, DATE_FORMAT(allocation_date, '%Y-%m-%d') AS allocation_date, shift
       FROM seat_allocations WHERE allocation_date BETWEEN DATE_SUB(CURDATE(), INTERVAL 90 DAY)
       AND DATE_ADD(CURDATE(), INTERVAL 60 DAY)`,
    );
    const occupancy = new Map<string, Shift[]>();
    for (const row of realAllocations) {
      const key = `${row.seat_id}|${row.allocation_date}`;
      occupancy.set(key, [...(occupancy.get(key) ?? []), row.shift as Shift]);
    }
    const closureSet = new Set(closureDates);

    const managers = [
      { email: `manager01${DEMO_DOMAIN}`, name: "Demo Manager One" },
      { email: `manager02${DEMO_DOMAIN}`, name: "Demo Manager Two" },
    ];
    const students = [
      ...Array.from({ length: 13 }, (_, i) => ({
        email: `active${String(i + 1).padStart(2, "0")}${DEMO_DOMAIN}`,
        name: `Demo Active Student ${i + 1}`,
        status: "active" as const,
        age: 115 - i * 6,
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        email: `inactive${String(i + 1).padStart(2, "0")}${DEMO_DOMAIN}`,
        name: `Demo Inactive Student ${i + 1}`,
        status: "inactive" as const,
        age: 150 - i * 8,
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        email: `blacklisted${String(i + 1).padStart(2, "0")}${DEMO_DOMAIN}`,
        name: `Demo Blacklisted Student ${i + 1}`,
        status: "blacklisted" as const,
        age: 130 - i * 9,
      })),
    ];
    const passwordHash = await bcrypt.hash(PASSWORD, BCRYPT_ROUNDS);
    const managerIds: number[] = [];
    for (const manager of managers) {
      const [result] = await connection.query<ResultSetHeader>(
        `INSERT INTO users (name, email, password_hash, role, status, created_at)
         VALUES (?, ?, ?, 'manager', 'active', DATE_SUB(NOW(), INTERVAL 100 DAY))`,
        [manager.name, manager.email, passwordHash],
      );
      managerIds.push(result.insertId);
    }
    const studentIds: number[] = [];
    for (const student of students) {
      const [result] = await connection.query<ResultSetHeader>(
        `INSERT INTO users (name, email, password_hash, role, status, created_at)
         VALUES (?, ?, ?, 'student', ?, DATE_SUB(NOW(), INTERVAL ? DAY))`,
        [
          student.name,
          student.email,
          passwordHash,
          student.status,
          student.age,
        ],
      );
      studentIds.push(result.insertId);
    }

    let pastCount = 0;
    let futureCount = 0;
    const book = async (
      studentIndex: number,
      duration: Plan["duration_type"],
      shift: Shift,
      startOffset: number,
      past: boolean,
      preferredSeat?: Seat,
    ): Promise<number> => {
      const plan = planFor(duration, shift);
      const start = dateAt(today, startOffset);
      const end = dateAt(start, durationDays(plan) - 1);
      const dates = Array.from({ length: durationDays(plan) }, (_, i) =>
        dateAt(start, i),
      );
      if (dates.some((date) => closureSet.has(date)))
        throw new Error(
          `Generated booking overlaps a demo closure: ${start}–${end}`,
        );
      const candidates = preferredSeat
        ? [
            preferredSeat,
            ...seats.filter((seat) => seat.id !== preferredSeat.id),
          ]
        : [...seats];
      const seat = candidates.find(
        (candidate) =>
          (past || Boolean(candidate.is_operational)) &&
          dates.every(
            (date) =>
              !(occupancy.get(`${candidate.id}|${date}`) ?? []).some(
                (existing) => conflicts(shift, existing),
              ),
          ),
      );
      if (!seat)
        throw new Error(
          `No conflict-free seat for ${duration}/${shift} beginning ${start}.`,
        );
      const [result] = await connection.query<ResultSetHeader>(
        `INSERT INTO subscriptions (user_id, seat_id, pricing_plan_id, start_date, end_date, shift, payment_status, amount_paid, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, DATE_SUB(?, INTERVAL 1 DAY))`,
        [
          studentIds[studentIndex],
          seat.id,
          plan.id,
          start,
          end,
          shift,
          plan.price,
          start,
        ],
      );
      for (const date of dates) {
        await connection.query(
          "INSERT INTO seat_allocations (subscription_id, seat_id, allocation_date, shift) VALUES (?, ?, ?, ?)",
          [result.insertId, seat.id, date, shift],
        );
        const key = `${seat.id}|${date}`;
        occupancy.set(key, [...(occupancy.get(key) ?? []), shift]);
      }
      if (past) pastCount++;
      else futureCount++;
      return seat.id;
    };

    // 27 historical subscriptions; the first nine students each have two renewals.
    const historyPlans: Array<[Plan["duration_type"], Shift]> = [
      ["monthly", "full"],
      ["weekly", "first_half"],
      ["monthly", "second_half"],
      ["weekly", "full"],
      ["daily", "full"],
      ["monthly", "first_half"],
      ["weekly", "second_half"],
      ["monthly", "full"],
      ["weekly", "first_half"],
    ];
    for (let i = 0; i < 18; i++) {
      const [duration, shift] = historyPlans[i % historyPlans.length];
      await book(i, duration, shift, -90 + (i % 12), true);
      if (i < 9) {
        const [renewalDuration, renewalShift] =
          historyPlans[(i + 3) % historyPlans.length];
        await book(i, renewalDuration, renewalShift, -48 + (i % 10), true);
      }
    }

    // 15 current/upcoming subscriptions. Paired half shifts intentionally share a cubicle.
    const firstHalfSeat = await book(1, "weekly", "first_half", 7, false);
    await book(0, "weekly", "full", 0, false);
    await book(
      2,
      "weekly",
      "second_half",
      7,
      false,
      seats.find((seat) => seat.id === firstHalfSeat),
    );
    const upcoming: Array<[number, Plan["duration_type"], Shift, number]> = [
      [3, "weekly", "full", 16],
      [4, "weekly", "full", 23],
      [5, "weekly", "full", 36],
      [6, "weekly", "full", 43],
      [7, "weekly", "full", 50],
      [8, "daily", "full", 2],
      [9, "daily", "full", 8],
      [10, "daily", "full", 14],
      [11, "daily", "full", 20],
      [12, "daily", "full", 28],
      [0, "daily", "full", 34],
      [1, "daily", "full", 58],
    ];
    for (const [studentIndex, duration, shift, startOffset] of upcoming) {
      await book(studentIndex, duration, shift, startOffset, false);
    }

    for (let i = 0; i < closureDates.length; i++) {
      await connection.query(
        "INSERT INTO library_closures (closure_date, reason, created_by) VALUES (?, ?, ?)",
        [
          closureDates[i],
          i < 2
            ? "Demo historical library closure"
            : "Demo upcoming library closure",
          managerIds[i % 2],
        ],
      );
    }

    const walletBalances = [180, 360, 540, 180, 360, 540];
    let walletTransactionCount = 0;
    for (let i = 0; i < walletBalances.length; i++) {
      const payout = i < 3 ? 180 : i < 5 ? 180 : 0;
      const credit = walletBalances[i] + 180 + payout;
      const entries: Array<
        [
          number,
          "closure_credit" | "booking_deduction" | "refund_payout",
          "completed" | "pending_payout",
          string,
        ]
      > = [
        [
          credit,
          "closure_credit",
          "completed",
          "Demo credit from library closure",
        ],
        [
          180,
          "booking_deduction",
          "completed",
          "Demo subscription wallet deduction",
        ],
      ];
      if (payout)
        entries.push([
          payout,
          "refund_payout",
          i < 3 ? "pending_payout" : "completed",
          i < 3
            ? "Demo refund payout awaiting staff review"
            : "Demo refund paid by cash/UPI",
        ]);
      for (const [amount, type, status, description] of entries) {
        await connection.query(
          "INSERT INTO wallet_transactions (user_id, amount, type, status, description, created_at) VALUES (?, ?, ?, ?, ?, DATE_SUB(NOW(), INTERVAL 2 DAY))",
          [studentIds[i], amount, type, status, description],
        );
        walletTransactionCount++;
      }
      await connection.query(
        "UPDATE users SET credit_balance = ? WHERE id = ?",
        [walletBalances[i], studentIds[i]],
      );
    }

    const notices = [
      [
        "Demo notice: extended study hours",
        "The reading room is open until 10 PM during the exam period.",
        null,
      ],
      [
        "Demo notice: keep cubicles clear",
        "Please leave your desk clean after your shift.",
        null,
      ],
      [
        "Personal demo notice",
        "Your subscription history is ready for review.",
        studentIds[0],
      ],
      [
        "Personal wallet notice",
        "A demo wallet credit is available in your student workspace.",
        studentIds[1],
      ],
    ] as const;
    for (const [title, content, target] of notices) {
      await connection.query(
        "INSERT INTO notices (title, content, target_user_id, created_by) VALUES (?, ?, ?, ?)",
        [title, content, target, managerIds[0]],
      );
    }

    const maintenance = [
      [
        seats.find((seat) => seat.seat_identifier === "C17")!.id,
        studentIds[0],
        "Demo: desk lamp flickers intermittently.",
        "open",
      ],
      [
        seats.find((seat) => seat.seat_identifier === "C18")!.id,
        studentIds[1],
        "Demo: chair adjustment lever is loose.",
        "open",
      ],
      [
        seats.find((seat) => seat.seat_identifier === "C19")!.id,
        studentIds[2],
        "Demo: power outlet was inspected and repaired.",
        "resolved",
      ],
      [
        seats.find((seat) => seat.seat_identifier === "C20")!.id,
        studentIds[3],
        "Demo: keyboard tray was tightened.",
        "resolved",
      ],
    ] as const;
    for (const [seatId, userId, description, status] of maintenance) {
      await connection.query(
        "INSERT INTO maintenance_requests (seat_id, user_id, issue_description, status) VALUES (?, ?, ?, ?)",
        [seatId, userId, description, status],
      );
    }
    await connection.query(
      "UPDATE seats SET is_operational = FALSE WHERE seat_identifier = 'C20'",
    );

    // Keep the visible account timeline chronological even when a registration was
    // initially generated later than a student's earliest historical subscription.
    await connection.query(
      `UPDATE users AS u
       JOIN (
         SELECT user_id, MIN(start_date) AS first_subscription
         FROM subscriptions GROUP BY user_id
       ) AS history ON history.user_id = u.id
       SET u.created_at = LEAST(u.created_at, DATE_SUB(history.first_subscription, INTERVAL 1 DAY))
       WHERE u.email LIKE ?`,
      [`%${DEMO_DOMAIN}`],
    );
    await connection.query(
      `UPDATE wallet_transactions AS wt
       JOIN users AS u ON u.id = wt.user_id
       SET wt.created_at = GREATEST(wt.created_at, u.created_at)
       WHERE u.email LIKE ?`,
      [`%${DEMO_DOMAIN}`],
    );

    await connection.commit();
    console.log("Demo seed complete.");
    console.log(`Shared password: ${PASSWORD}`);
    console.log(
      `Managers (2): ${managers.map((user) => user.email).join(", ")}`,
    );
    console.log(
      `Active students (13): ${students
        .filter((user) => user.status === "active")
        .map((user) => user.email)
        .join(", ")}`,
    );
    console.log(
      `Inactive students (3): ${students
        .filter((user) => user.status === "inactive")
        .map((user) => user.email)
        .join(", ")}`,
    );
    console.log(
      `Blacklisted students (2): ${students
        .filter((user) => user.status === "blacklisted")
        .map((user) => user.email)
        .join(", ")}`,
    );
    console.log(
      `Subscriptions: ${pastCount} past, ${futureCount} current/upcoming.`,
    );
    console.log(
      `Wallet transactions: ${walletTransactionCount} (including 3 pending payouts).`,
    );
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
    await pool.end();
  }
}

run().catch((error: unknown) => {
  console.error("Demo seed failed; transaction rolled back:", error);
  process.exitCode = 1;
});
