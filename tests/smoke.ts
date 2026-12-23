import "dotenv/config";
import pool from "../src/db";
import { todayIST } from "../src/utils/dateHelpers";

const baseUrl = process.env.SMOKE_BASE_URL || "http://localhost:5000/api";
const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const studentPassword = "Password@123";
const resetPassword = "ResetPass!123";
const createdUserIds: number[] = [];
const subscriptionIds: number[] = [];
const closureIds: number[] = [];
const noticeIds: number[] = [];
const maintenanceIds: number[] = [];

type ApiResponse<T = Record<string, unknown>> = {
  status: number;
  body: T;
  retryAfter: string | null;
};

async function request<T = Record<string, unknown>>(
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<ApiResponse<T>> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method || "GET",
    headers: {
      ...(options.body === undefined
        ? {}
        : { "Content-Type": "application/json" }),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let body: unknown = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  return {
    status: response.status,
    body: body as T,
    retryAfter: response.headers.get("Retry-After"),
  };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function expectStatus(
  result: ApiResponse,
  status: number,
  label: string,
): void {
  assert(
    result.status === status,
    `${label}: expected ${status}, got ${result.status}: ${JSON.stringify(result.body)}`,
  );
}

function futureDate(offsetDays: number): string {
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

async function findAvailableSlot(count: number): Promise<{
  date: string;
  seats: Array<{ id: number; seat_identifier: string }>;
}> {
  for (let offset = 3; offset <= 120; offset += 1) {
    const date = futureDate(offset);
    const [closures] = await pool.query<any[]>(
      "SELECT id FROM library_closures WHERE closure_date = ? LIMIT 1",
      [date],
    );
    if (closures.length) continue;
    const [allocations] = await pool.query<any[]>(
      "SELECT id FROM seat_allocations WHERE allocation_date = ? LIMIT 1",
      [date],
    );
    // A closure refunds every booking for its date, so test only on a date
    // with no existing allocations anywhere in the library.
    if (allocations.length) continue;

    const result = await request<{
      seats: Array<{ id: number; seat_identifier: string }>;
    }>(`/seats/availability?start_date=${date}&end_date=${date}&shift=full`);
    expectStatus(result, 200, `seat availability for ${date}`);
    if (result.body.seats.length >= count) {
      return { date, seats: result.body.seats.slice(0, count) };
    }
  }
  throw new Error(
    `Could not find an open date with ${count} available seats in the next 120 days.`,
  );
}

async function registerStudent(
  email: string,
  name: string,
): Promise<{ id: number; token: string }> {
  const result = await request<{ token: string; user: { id: number } }>(
    "/auth/register",
    {
      method: "POST",
      body: { name, email, password: studentPassword },
    },
  );
  expectStatus(result, 201, "student registration");
  createdUserIds.push(result.body.user.id);
  return { id: result.body.user.id, token: result.body.token };
}

async function createBooking(
  token: string,
  seatId: number,
  planId: number,
  date: string,
  options: {
    useWalletCredit?: boolean;
    legacyEndDate?: string;
    shift?: "full" | "first_half" | "second_half";
  } = {},
) {
  const { useWalletCredit, legacyEndDate, shift = "full" } = options;
  const result = await request<{
    subscription: {
      id: number;
      end_date: string;
      days_booked: number;
      closed_days_skipped: number;
      amount_paid: number | string;
      wallet_discount: number | string;
    };
  }>("/bookings", {
    method: "POST",
    token,
    body: {
      seat_id: seatId,
      pricing_plan_id: planId,
      start_date: date,
      ...(legacyEndDate ? { end_date: legacyEndDate } : {}),
      shift,
      ...(useWalletCredit ? { use_wallet_credit: true } : {}),
    },
  });
  if (result.status === 201) subscriptionIds.push(result.body.subscription.id);
  return result;
}

async function cleanup(): Promise<void> {
  if (createdUserIds.length === 0) return;
  const ids = createdUserIds;
  if (closureIds.length)
    await pool.query("DELETE FROM library_closures WHERE id IN (?)", [
      closureIds,
    ]);
  if (noticeIds.length)
    await pool.query("DELETE FROM notices WHERE id IN (?)", [noticeIds]);
  if (maintenanceIds.length)
    await pool.query("DELETE FROM maintenance_requests WHERE id IN (?)", [
      maintenanceIds,
    ]);
  await pool.query("DELETE FROM password_resets WHERE user_id IN (?)", [ids]);
  await pool.query("DELETE FROM wallet_transactions WHERE user_id IN (?)", [
    ids,
  ]);
  if (subscriptionIds.length) {
    await pool.query(
      "DELETE FROM seat_allocations WHERE subscription_id IN (?)",
      [subscriptionIds],
    );
    await pool.query("DELETE FROM subscriptions WHERE id IN (?)", [
      subscriptionIds,
    ]);
  }
  await pool.query("DELETE FROM users WHERE id IN (?)", [ids]);
}

async function main(): Promise<void> {
  let activeError: unknown;
  try {
    const adminEmail = process.env.SMOKE_ADMIN_EMAIL || "admin@library.com";
    const adminPassword =
      (process.env.SMOKE_ADMIN_PASSWORD || "").trim() || "Admin@123";
    const adminLogin = await request<{ token: string }>("/auth/login", {
      method: "POST",
      body: { email: adminEmail, password: adminPassword },
    });
    expectStatus(
      adminLogin,
      200,
      "admin login (set SMOKE_ADMIN_PASSWORD if the seed admin password was customized)",
    );
    const adminToken = adminLogin.body.token;

    const managerEmail = `smoke-manager-${suffix}@example.test`;
    const managerCreation = await request<{ user: { id: number } }>(
      "/auth/register-manager",
      {
        method: "POST",
        token: adminToken,
        body: {
          name: "Smoke Manager",
          email: managerEmail,
          password: studentPassword,
        },
      },
    );
    expectStatus(managerCreation, 201, "admin creates manager");
    const managerId = managerCreation.body.user.id;
    createdUserIds.push(managerId);
    const managerLogin = await request<{ token: string }>("/auth/login", {
      method: "POST",
      body: { email: managerEmail, password: studentPassword },
    });
    expectStatus(managerLogin, 200, "manager login");
    const managerToken = managerLogin.body.token;

    const studentA = await registerStudent(
      `smoke-a-${suffix}@example.test`,
      "Smoke Student A",
    );
    const studentB = await registerStudent(
      `smoke-b-${suffix}@example.test`,
      "Smoke Student B",
    );

    const plansResult = await request<{
      plans: Array<{
        id: number;
        duration_type: string;
        shift_type: string;
        price: number | string;
      }>;
    }>("/pricing-plans");
    expectStatus(plansResult, 200, "list pricing plans");
    const dailyPlan = plansResult.body.plans.find(
      (plan) => plan.duration_type === "daily" && plan.shift_type === "full",
    );
    assert(dailyPlan, "seeded daily full-day pricing plan is missing");
    const weeklyPlan = plansResult.body.plans.find(
      (plan) => plan.duration_type === "weekly" && plan.shift_type === "full",
    );
    assert(weeklyPlan, "seeded weekly full-day pricing plan is missing");
    const weeklyFirst = plansResult.body.plans.find(
      (plan) =>
        plan.duration_type === "weekly" && plan.shift_type === "first_half",
    );
    const weeklySecond = plansResult.body.plans.find(
      (plan) =>
        plan.duration_type === "weekly" && plan.shift_type === "second_half",
    );
    const monthlyFull = plansResult.body.plans.find(
      (plan) => plan.duration_type === "monthly" && plan.shift_type === "full",
    );
    assert(
      weeklyFirst && weeklySecond && monthlyFull,
      "weekly half-day and monthly full-day plans are required",
    );

    const seatsResult = await request<{
      seats: Array<{ id: number; seat_identifier: string }>;
    }>("/seats", { token: managerToken });
    expectStatus(seatsResult, 200, "manager lists seats");
    const seatIds = new Map(
      seatsResult.body.seats.map((seat) => [seat.seat_identifier, seat.id]),
    );
    for (const name of ["C1", "C2", "C3", "C4", "C5", "C20"]) {
      assert(seatIds.has(name), `seeded seat ${name} is missing`);
    }

    const bookingBody = {
      seat_id: seatIds.get("C1"),
      pricing_plan_id: dailyPlan.id,
      start_date: futureDate(4),
      end_date: futureDate(4),
      shift: "full",
    };
    for (const [label, token] of [
      ["admin", adminToken],
      ["manager", managerToken],
    ] as const) {
      expectStatus(
        await request("/bookings", {
          method: "POST",
          token,
          body: bookingBody,
        }),
        403,
        `${label} booking RBAC`,
      );
      expectStatus(
        await request("/bookings/my", { token }),
        403,
        `${label} own bookings RBAC`,
      );
    }

    // A closure should remove an existing allocation and credit the student at the daily full-day rate.
    const closureSlot = await findAvailableSlot(1);
    const closureDate = closureSlot.date;
    const closureBooking = await createBooking(
      studentA.token,
      closureSlot.seats[0].id,
      dailyPlan.id,
      closureDate,
    );
    expectStatus(closureBooking, 201, "create booking for closure credit");
    const closureResult = await request<{
      closure_id: number;
      allocations_removed: number;
    }>("/closures", {
      method: "POST",
      token: managerToken,
      body: {
        closure_date: closureDate,
        reason: `Smoke closure ${suffix}`,
      },
    });
    expectStatus(closureResult, 201, "manager creates closure");
    closureIds.push(closureResult.body.closure_id);
    assert(
      closureResult.body.allocations_removed === 1,
      "closure should remove the test booking allocation",
    );
    const balanceAfterClosure = await request<{
      credit_balance: string | number;
    }>("/wallet/balance", { token: studentA.token });
    expectStatus(
      balanceAfterClosure,
      200,
      "wallet balance after closure credit",
    );
    const dailyPrice = Number(dailyPlan.price);
    assert(
      Number(balanceAfterClosure.body.credit_balance) === dailyPrice,
      "closure credit did not match the daily full-day price",
    );

    // Find an unused window so creating test closures cannot credit real bookings.
    let startOffset = 121;
    for (; startOffset <= 180; startOffset += 9) {
      const dates = [futureDate(startOffset), futureDate(startOffset + 8)];
      const [[used]] = await pool.query<any[]>(
        "SELECT 1 FROM library_closures WHERE closure_date BETWEEN ? AND ? UNION ALL " +
          "SELECT 1 FROM seat_allocations WHERE allocation_date BETWEEN ? AND ? LIMIT 1",
        [...dates, ...dates],
      );
      if (!used) break;
    }
    assert(startOffset <= 180, "could not find an unused weekly test window");
    const weeklyStart = futureDate(startOffset);
    const weeklyEnd = futureDate(startOffset + 8);
    const weeklyClosures = await request<{
      closure_ids: number[];
      allocations_removed: number;
    }>("/closures", {
      method: "POST",
      token: managerToken,
      body: {
        start_date: futureDate(startOffset + 1),
        end_date: futureDate(startOffset + 2),
        reason: "Smoke weekly extension " + suffix,
      },
    });
    expectStatus(
      weeklyClosures,
      201,
      "schedule two closures during the weekly pass",
    );
    closureIds.push(...weeklyClosures.body.closure_ids);
    assert(
      weeklyClosures.body.allocations_removed === 0,
      "weekly closure window should have no allocations",
    );

    type TierAvailability = {
      query: {
        end_date: string;
        active_days: number;
        closed_days_skipped: number;
        allocation_dates: string[];
      };
      seats: { id: number }[];
    };
    const weeklyPath =
      "/seats/availability?start_date=" +
      weeklyStart +
      "&pricing_plan_id=" +
      weeklyPlan.id;
    const weeklySeats = await request<TierAvailability>(weeklyPath);
    expectStatus(
      weeklySeats,
      200,
      "weekly availability skips scheduled closures",
    );
    assert(
      weeklySeats.body.query.end_date === weeklyEnd &&
        weeklySeats.body.query.active_days === 7 &&
        weeklySeats.body.query.closed_days_skipped === 2,
      "weekly availability should extend by two days",
    );
    const [blockedSeat, openSeat] = weeklySeats.body.seats;
    assert(
      blockedSeat && openSeat,
      "weekly extension test needs two available seats",
    );

    const closedStart = await request(
      "/seats/availability?start_date=" +
        closureDate +
        "&pricing_plan_id=" +
        dailyPlan.id,
    );
    expectStatus(closedStart, 409, "plan availability on a closed start date");
    const durationOnly = await request<TierAvailability>(
      "/seats/availability?start_date=" +
        weeklyStart +
        "&duration_type=weekly&shift=full",
    );
    expectStatus(durationOnly, 200, "availability by duration and shift");
    assert(
      durationOnly.body.query.end_date === weeklyEnd,
      "duration-only schedule should match plan availability",
    );

    const blocker = await createBooking(
      studentB.token,
      blockedSeat.id,
      dailyPlan.id,
      weeklyEnd,
      { legacyEndDate: futureDate(startOffset + 12) },
    );
    expectStatus(
      blocker,
      201,
      "create daily booking on extended weekly end date",
    );
    assert(
      blocker.body.subscription.end_date === weeklyEnd &&
        blocker.body.subscription.days_booked === 1,
      "daily plan must allocate one day even with a supplied legacy end_date",
    );
    const weeklyWithBlocker = await request<TierAvailability>(weeklyPath);
    expectStatus(
      weeklyWithBlocker,
      200,
      "weekly availability checks extended end date",
    );
    assert(
      !weeklyWithBlocker.body.seats.some((seat) => seat.id === blockedSeat.id),
      "extended end date blocks seat availability",
    );
    expectStatus(
      await createBooking(
        studentA.token,
        blockedSeat.id,
        weeklyPlan.id,
        weeklyStart,
      ),
      409,
      "weekly collision on extended end date",
    );

    const weeklyBooking = await createBooking(
      studentA.token,
      openSeat.id,
      weeklyPlan.id,
      weeklyStart,
    );
    expectStatus(
      weeklyBooking,
      201,
      "book weekly pass without client end_date",
    );
    assert(
      weeklyBooking.body.subscription.end_date === weeklyEnd &&
        weeklyBooking.body.subscription.days_booked === 7 &&
        weeklyBooking.body.subscription.closed_days_skipped === 2,
      "weekly booking should include seven active study days and skip two closures",
    );
    const [studyDates] = await pool.query<any[]>(
      "SELECT DATE_FORMAT(allocation_date, '%Y-%m-%d') AS study_day FROM seat_allocations " +
        "WHERE subscription_id = ? ORDER BY allocation_date",
      [weeklyBooking.body.subscription.id],
    );
    const expectedStudyDates = [0, 3, 4, 5, 6, 7, 8].map((offset) =>
      futureDate(startOffset + offset),
    );
    assert(
      JSON.stringify(studyDates.map((row) => row.study_day)) ===
        JSON.stringify(expectedStudyDates),
      "allocation rows should match the open dates only",
    );

    const ownBookings = await request<{
      bookings: { id: number; allocation_dates: string[] }[];
    }>("/bookings/my", { token: studentA.token });
    expectStatus(ownBookings, 200, "student reads booked study dates");
    const bookedWeek = ownBookings.body.bookings.find(
      (booking) => booking.id === weeklyBooking.body.subscription.id,
    );
    assert(
      JSON.stringify(bookedWeek?.allocation_dates) ===
        JSON.stringify(expectedStudyDates),
      "the dashboard should receive actual allocations without skipped closures",
    );

    // Use a later week with three free cubicles so student rules are tested independently of seat collisions.
    let overlapWeek: { start: string; snapshot: TierAvailability } | undefined;
    for (let offset = 190; offset <= 280; offset += 1) {
      const start = futureDate(offset);
      const result = await request<TierAvailability>(
        "/seats/availability?start_date=" +
          start +
          "&pricing_plan_id=" +
          weeklyPlan.id,
      );
      if (result.status === 409) continue;
      expectStatus(
        result,
        200,
        "find available week for student collision checks",
      );
      if (result.body.seats.length >= 3) {
        overlapWeek = { start, snapshot: result.body };
        break;
      }
    }
    assert(
      overlapWeek,
      "student collision tests need three available cubicles for a week",
    );
    const overlapStart = overlapWeek.start;
    const [seatA, seatB, seatC] = overlapWeek.snapshot.seats;
    const [dayOne, dayTwo, dayThree] =
      overlapWeek.snapshot.query.allocation_dates;
    const firstHalf = { shift: "first_half" } as const;
    const secondHalf = { shift: "second_half" } as const;

    const simultaneous = await Promise.all([
      createBooking(
        studentA.token,
        seatA.id,
        weeklyFirst.id,
        overlapStart,
        firstHalf,
      ),
      createBooking(
        studentA.token,
        seatB.id,
        weeklyFirst.id,
        overlapStart,
        firstHalf,
      ),
    ]);
    assert(
      simultaneous.filter((result) => result.status === 201).length === 1 &&
        simultaneous.filter((result) => result.status === 409).length === 1,
      "concurrent first-half bookings on different cubicles must produce one booking and one student conflict",
    );
    const firstHalfSeat = simultaneous[0].status === 201 ? seatA : seatB;
    const freeSeat = firstHalfSeat.id === seatA.id ? seatB : seatA;

    const duplicateHalf = await createBooking(
      studentA.token,
      freeSeat.id,
      weeklyFirst.id,
      overlapStart,
      firstHalf,
    );
    expectStatus(
      duplicateHalf,
      409,
      "reject duplicate half-shift on a different cubicle",
    );
    assert(
      "error" in duplicateHalf.body &&
        String(duplicateHalf.body.error).includes("booking for this shift"),
      "expected a duplicate shift error",
    );
    for (const plan of [weeklyPlan, monthlyFull]) {
      const overlap = await createBooking(
        studentA.token,
        freeSeat.id,
        plan.id,
        overlapStart,
      );
      expectStatus(
        overlap,
        409,
        "reject " +
          plan.duration_type +
          " full day overlapping a first-half plan",
      );
      assert(
        "error" in overlap.body &&
          String(overlap.body.error).includes(
            "cannot overlap an existing active subscription",
          ),
        "expected a full-day tier conflict",
      );
    }

    expectStatus(
      await createBooking(
        studentB.token,
        seatC.id,
        weeklyFirst.id,
        overlapStart,
        firstHalf,
      ),
      201,
      "create first half for complementary coverage",
    );
    expectStatus(
      await createBooking(
        studentB.token,
        firstHalfSeat.id,
        weeklySecond.id,
        overlapStart,
        secondHalf,
      ),
      201,
      "allow complementary half-shift",
    );
    const bothHalves = await createBooking(
      studentB.token,
      freeSeat.id,
      dailyPlan.id,
      dayOne,
    );
    expectStatus(
      bothHalves,
      409,
      "reject daily full day when student holds both halves",
    );
    assert(
      "error" in bothHalves.body &&
        String(bothHalves.body.error).includes("full-day coverage"),
      "expected a full-day coverage error for both halves",
    );

    for (const day of [dayOne, dayTwo, dayThree]) {
      expectStatus(
        await createBooking(studentA.token, freeSeat.id, dailyPlan.id, day),
        201,
        "allow daily full day over a single half on " + day,
      );
    }
    const alreadyFull = await createBooking(
      studentA.token,
      seatC.id,
      dailyPlan.id,
      dayThree,
    );
    expectStatus(
      alreadyFull,
      409,
      "reject daily full day when student already holds a full-day pass",
    );
    assert(
      "error" in alreadyFull.body &&
        String(alreadyFull.body.error).includes("full-day coverage"),
      "expected a full-day coverage error for a full shift",
    );

    // Closure dates must reject new bookings; then validate wallet deduction and persisted transaction.
    expectStatus(
      await createBooking(
        studentA.token,
        seatIds.get("C2")!,
        dailyPlan.id,
        closureDate,
      ),
      409,
      "booking on closed date",
    );
    const walletSlot = await findAvailableSlot(1);
    const walletBooking = await createBooking(
      studentA.token,
      walletSlot.seats[0].id,
      dailyPlan.id,
      walletSlot.date,
      { useWalletCredit: true },
    );
    expectStatus(walletBooking, 201, "booking with wallet credit");
    assert(
      Number(walletBooking.body.subscription.wallet_discount) === dailyPrice,
      "wallet discount should consume the available credit",
    );
    assert(
      Number(walletBooking.body.subscription.amount_paid) === 0,
      "wallet-credit booking should save zero amount_paid",
    );
    const balanceAfterBooking = await request<{
      credit_balance: string | number;
    }>("/wallet/balance", { token: studentA.token });
    expectStatus(
      balanceAfterBooking,
      200,
      "wallet balance after booking deduction",
    );
    assert(
      Number(balanceAfterBooking.body.credit_balance) === 0,
      "booking did not deduct wallet credit",
    );
    const [deductions] = await pool.query<any[]>(
      `SELECT amount FROM wallet_transactions WHERE user_id = ? AND type = 'booking_deduction' ORDER BY id DESC LIMIT 1`,
      [studentA.id],
    );
    assert(
      deductions.length === 1 && Number(deductions[0].amount) === dailyPrice,
      "booking_deduction transaction is missing or incorrect",
    );

    // Reassignment must reject conflicts and move all future allocations when clear.
    const reassignSlot = await findAvailableSlot(3);
    const reassignDate = reassignSlot.date;
    const originalSeatBooking = await createBooking(
      studentA.token,
      reassignSlot.seats[0].id,
      dailyPlan.id,
      reassignDate,
    );
    expectStatus(originalSeatBooking, 201, "create booking for reassignment");
    const blockingBooking = await createBooking(
      studentB.token,
      reassignSlot.seats[1].id,
      dailyPlan.id,
      reassignDate,
    );
    expectStatus(
      blockingBooking,
      201,
      "create booking that blocks reassignment",
    );
    const subId = originalSeatBooking.body.subscription.id;
    expectStatus(
      await request(`/bookings/${subId}/reassign`, {
        method: "POST",
        token: managerToken,
        body: { new_seat_id: reassignSlot.seats[1].id },
      }),
      409,
      "conflicting reassignment",
    );
    const reassigned = await request<{
      new_seat_id: number;
      allocations_moved: number;
    }>(`/bookings/${subId}/reassign`, {
      method: "POST",
      token: managerToken,
      body: { new_seat_id: reassignSlot.seats[2].id },
    });
    expectStatus(reassigned, 200, "conflict-free reassignment");
    assert(
      reassigned.body.new_seat_id === reassignSlot.seats[2].id &&
        reassigned.body.allocations_moved === 1,
      "reassignment did not move the expected allocation",
    );

    // Exercise both operational values, then restore the original state.
    const seat20 = seatIds.get("C20")!;
    const [[originalSeat]] = await pool.query<any[]>(
      "SELECT is_operational FROM seats WHERE id = ?",
      [seat20],
    );
    const operationalPath = "/seats/" + seat20 + "/operational";
    try {
      expectStatus(
        await request(operationalPath, {
          method: "PATCH",
          token: managerToken,
          body: { is_operational: false },
        }),
        200,
        "manager disables seat",
      );
      expectStatus(
        await request(operationalPath, {
          method: "PATCH",
          token: adminToken,
          body: { is_operational: true },
        }),
        200,
        "admin enables seat",
      );
    } finally {
      if (!originalSeat.is_operational) {
        expectStatus(
          await request(operationalPath, {
            method: "PATCH",
            token: adminToken,
            body: { is_operational: false },
          }),
          200,
          "admin restores original offline seat state",
        );
      }
    }

    // Maintenance lifecycle and staff RBAC.
    const maintenance = await request<{ request_id: number }>("/maintenance", {
      method: "POST",
      token: studentA.token,
      body: {
        seat_id: seatIds.get("C20"),
        issue_description: `Smoke maintenance issue ${suffix}`,
      },
    });
    expectStatus(maintenance, 201, "student submits maintenance request");
    maintenanceIds.push(maintenance.body.request_id);
    expectStatus(
      await request("/maintenance", { token: studentA.token }),
      403,
      "student cannot list maintenance queue",
    );
    const maintenanceList = await request<{
      maintenance_requests: Array<{ id: number }>;
    }>("/maintenance", { token: managerToken });
    expectStatus(maintenanceList, 200, "manager lists maintenance queue");
    assert(
      maintenanceList.body.maintenance_requests.some(
        (item) => item.id === maintenance.body.request_id,
      ),
      "new maintenance request is missing from staff queue",
    );
    expectStatus(
      await request(`/maintenance/${maintenance.body.request_id}/resolve`, {
        method: "PATCH",
        token: managerToken,
      }),
      200,
      "manager resolves maintenance request",
    );

    // Global and user-tagged notices are scoped correctly.
    const globalNotice = await request<{ notice_id: number }>("/notices", {
      method: "POST",
      token: managerToken,
      body: { title: "Smoke Global", content: `Broadcast ${suffix}` },
    });
    expectStatus(globalNotice, 201, "manager publishes global notice");
    noticeIds.push(globalNotice.body.notice_id);
    const personalNotice = await request<{ notice_id: number }>("/notices", {
      method: "POST",
      token: adminToken,
      body: {
        title: "Smoke Personal",
        content: `Tagged ${suffix}`,
        target_user_id: studentA.id,
      },
    });
    expectStatus(personalNotice, 201, "admin publishes targeted notice");
    noticeIds.push(personalNotice.body.notice_id);
    const aNotices = await request<{ notices: Array<{ id: number }> }>(
      "/notices",
      { token: studentA.token },
    );
    const bNotices = await request<{ notices: Array<{ id: number }> }>(
      "/notices",
      { token: studentB.token },
    );
    expectStatus(aNotices, 200, "student receives notices");
    expectStatus(bNotices, 200, "second student receives notices");
    assert(
      aNotices.body.notices.some(
        (notice) => notice.id === globalNotice.body.notice_id,
      ),
      "student A did not receive global notice",
    );
    assert(
      aNotices.body.notices.some(
        (notice) => notice.id === personalNotice.body.notice_id,
      ),
      "targeted notice was not delivered to its user",
    );
    assert(
      bNotices.body.notices.some(
        (notice) => notice.id === globalNotice.body.notice_id,
      ),
      "student B did not receive global notice",
    );
    assert(
      !bNotices.body.notices.some(
        (notice) => notice.id === personalNotice.body.notice_id,
      ),
      "targeted notice leaked to another user",
    );
    expectStatus(
      await request(`/notices/${personalNotice.body.notice_id}`, {
        method: "DELETE",
        token: managerToken,
      }),
      200,
      "manager deletes notice",
    );
    noticeIds.splice(noticeIds.indexOf(personalNotice.body.notice_id), 1);

    const recoveryEmail = `smoke-a-${suffix}@example.test`;
    const askForReset = (body: { email?: string }) =>
      request("/auth/forgot-password", { method: "POST", body });
    const readResetTokens = async () => {
      const [tokens] = await pool.query<any[]>(
        `SELECT token, expires_at > NOW() AS is_valid,
                TIMESTAMPDIFF(SECOND, created_at, expires_at) AS lifetime_seconds
         FROM password_resets WHERE user_id = ?`,
        [studentA.id],
      );
      return tokens;
    };
    const submitReset = (token: string) =>
      request("/auth/reset-password", {
        method: "POST",
        body: { token, password: resetPassword },
      });

    const known = await askForReset({ email: recoveryEmail });
    expectStatus(known, 200, "forgot password for known user");
    const unknown = await askForReset({
      email: `missing-${suffix}@example.test`,
    });
    expectStatus(unknown, 200, "forgot password for unknown email");
    assert(
      unknown.body.message === known.body.message,
      "reset requests must return the same anti-enumeration response",
    );

    const initialTokens = await readResetTokens();
    assert(
      initialTokens.length === 1 && initialTokens[0].is_valid,
      "forgot-password should persist one valid token",
    );
    assert(
      Number(initialTokens[0].lifetime_seconds) === 900,
      "the token must expire exactly 15 minutes after issuance",
    );

    expectStatus(
      await askForReset({ email: recoveryEmail }),
      200,
      "request a replacement reset token",
    );
    const replacementTokens = await readResetTokens();
    assert(
      replacementTokens.length === 1 &&
        replacementTokens[0].token !== initialTokens[0].token,
      "a new request must replace the prior token",
    );
    expectStatus(
      await submitReset(initialTokens[0].token),
      400,
      "superseded reset token is rejected",
    );

    // 4th request within 15 minutes triggers forgot-password rate limit (429 + Retry-After).
    const forgotLimited = await askForReset({
      email: `ratelimit-${suffix}@example.test`,
    });
    expectStatus(forgotLimited, 429, "forgot-password rate limit exceeded");
    assert(
      typeof forgotLimited.body.message === "string" &&
        forgotLimited.body.message.length > 0 &&
        Number(forgotLimited.retryAfter) >= 1,
      "forgot-password 429 must include message JSON and Retry-After header",
    );

    await pool.query(
      "UPDATE password_resets SET expires_at = NOW() WHERE user_id = ?",
      [studentA.id],
    );
    expectStatus(
      await submitReset(replacementTokens[0].token),
      400,
      "reset token is rejected at or after expiry",
    );

    await pool.query(
      "UPDATE password_resets SET expires_at = DATE_ADD(NOW(), INTERVAL 15 MINUTE) WHERE user_id = ?",
      [studentA.id],
    );
    const [validToken] = await readResetTokens();
    assert(validToken?.is_valid, "missing valid reset token");
    const attempts = await Promise.all([
      submitReset(validToken.token),
      submitReset(validToken.token),
    ]);
    assert(
      attempts
        .map((attempt) => attempt.status)
        .sort()
        .join(",") === "200,400",
      "concurrent reset attempts must consume the token once",
    );
    assert(
      (await readResetTokens()).length === 0,
      "a successful reset must delete the used token",
    );
    expectStatus(
      await request("/auth/login", {
        method: "POST",
        body: { email: recoveryEmail, password: resetPassword },
      }),
      200,
      "login after password reset",
    );

    // Pagination & search on GET /api/users and GET /api/bookings.
    const usersPage = await request<{
      data: Array<{ id: number; email: string }>;
      pagination: {
        page: number;
        limit: number;
        total: number;
        totalPages: number;
      };
    }>(
      `/users?role=student&page=1&limit=10&search=smoke-a-${suffix}&status=inactive`,
      { token: adminToken },
    );
    expectStatus(usersPage, 200, "paginated student search");
    assert(
      usersPage.body.pagination?.page === 1 &&
        usersPage.body.pagination?.limit === 10 &&
        usersPage.body.data.some((u) => u.id === studentA.id),
      "paginated GET /api/users did not return matching studentA",
    );

    const usersLegacyLimit = await request<{
      users: Array<{ id: number }>;
    }>(`/users?role=student&search=smoke-b-${suffix}&limit=15`, {
      token: managerToken,
    });
    expectStatus(usersLegacyLimit, 200, "legacy array search with limit");
    assert(
      usersLegacyLimit.body.users.some((u) => u.id === studentB.id),
      "async student search did not find studentB",
    );

    const bookingsPage = await request<{
      data: Array<{ id: number; user_email: string }>;
      pagination: {
        page: number;
        limit: number;
        total: number;
        totalPages: number;
      };
    }>(`/bookings?page=1&limit=10&search=smoke-a-${suffix}`, {
      token: managerToken,
    });
    expectStatus(bookingsPage, 200, "paginated bookings search");
    assert(
      bookingsPage.body.pagination?.page === 1 &&
        bookingsPage.body.data.length >= 1 &&
        bookingsPage.body.data.every((b) =>
          b.user_email.includes(`smoke-a-${suffix}`),
        ),
      "paginated GET /api/bookings did not filter accurately",
    );

    // Dynamic cubicle capacity control (Admin only).
    expectStatus(
      await request("/seats/capacity", {
        method: "POST",
        token: managerToken,
        body: { target_count: seatsResult.body.seats.length + 1 },
      }),
      403,
      "manager cannot change cubicle capacity",
    );
    expectStatus(
      await request("/seats/capacity", {
        method: "POST",
        token: adminToken,
        body: { target_count: 0 },
      }),
      422,
      "capacity rejects count below 1",
    );

    const originalSeatCount = seatsResult.body.seats.length;
    const targetUp = originalSeatCount + 2;
    const scaledUp = await request<{
      previous_count: number;
      current_count: number;
      added: number;
      removed: number;
      warning: string | null;
    }>("/seats/capacity", {
      method: "POST",
      token: adminToken,
      body: { target_count: targetUp },
    });
    expectStatus(scaledUp, 200, "admin scales cubicle capacity up");
    assert(
      scaledUp.body.previous_count === originalSeatCount &&
        scaledUp.body.current_count === targetUp &&
        scaledUp.body.added === 2 &&
        scaledUp.body.removed === 0 &&
        scaledUp.body.warning === null,
      "scale-up capacity response mismatch",
    );

    const afterScaleSeats = await request<{
      seats: Array<{ id: number; seat_identifier: string }>;
    }>("/seats", { token: adminToken });
    expectStatus(afterScaleSeats, 200, "list seats after scale-up");
    const addedSeatOne = afterScaleSeats.body.seats.find(
      (s) => s.seat_identifier === `C${originalSeatCount + 1}`,
    );
    const addedSeatTwo = afterScaleSeats.body.seats.find(
      (s) => s.seat_identifier === `C${originalSeatCount + 2}`,
    );
    assert(
      addedSeatOne && addedSeatTwo,
      "sequentially scaled cubicles were not created",
    );

    const capacitySlot = await findAvailableSlot(1);
    const bookingOnNewSeat = await createBooking(
      studentA.token,
      addedSeatOne.id,
      dailyPlan.id,
      capacitySlot.date,
    );
    expectStatus(bookingOnNewSeat, 201, "book newly added cubicle");

    const scaledDown = await request<{
      previous_count: number;
      current_count: number;
      added: number;
      removed: number;
      warning: string | null;
    }>("/seats/capacity", {
      method: "POST",
      token: adminToken,
      body: { target_count: originalSeatCount },
    });
    expectStatus(scaledDown, 200, "scale down stops cleanly at booked cubicle");
    assert(
      scaledDown.body.removed === 1 &&
        scaledDown.body.current_count === originalSeatCount + 1 &&
        typeof scaledDown.body.warning === "string" &&
        scaledDown.body.warning.includes(addedSeatOne.seat_identifier),
      "scale-down should remove unused highest cubicle and stop with warning at booked cubicle",
    );

    // Remove the temporary smoke booking on the added cubicle so cleanup can restore original capacity cleanly.
    const capSubId = bookingOnNewSeat.body.subscription.id;
    await pool.query("DELETE FROM seat_allocations WHERE subscription_id = ?", [
      capSubId,
    ]);
    await pool.query("DELETE FROM subscriptions WHERE id = ?", [capSubId]);
    const idxToRemove = subscriptionIds.indexOf(capSubId);
    if (idxToRemove !== -1) subscriptionIds.splice(idxToRemove, 1);

    const restoredCapacity = await request<{
      current_count: number;
      removed: number;
      warning: string | null;
    }>("/seats/capacity", {
      method: "POST",
      token: adminToken,
      body: { target_count: originalSeatCount },
    });
    expectStatus(restoredCapacity, 200, "restore original cubicle capacity");
    assert(
      restoredCapacity.body.current_count === originalSeatCount &&
        restoredCapacity.body.warning === null,
      "failed to restore original cubicle capacity",
    );

    // Verify composite InnoDB index health & normalized second_half shift hours.
    const requiredIndexes: Array<[string, string]> = [
      ["seat_allocations", "idx_alloc_seat_date_shift"],
      ["seat_allocations", "idx_alloc_sub_date"],
      ["subscriptions", "idx_sub_user_dates"],
    ];
    for (const [tableName, indexName] of requiredIndexes) {
      const [idxRows] = await pool.query<any[]>(
        `SELECT INDEX_NAME FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
         LIMIT 1`,
        [tableName, indexName],
      );
      assert(
        idxRows.length === 1,
        `missing composite index ${indexName} on ${tableName} (run npm run db:migrate)`,
      );
    }
    const [legacyShiftRows] = await pool.query<any[]>(
      `SELECT id, end_time FROM pricing_plans
       WHERE shift_type = 'second_half' AND end_time IN ('22:00:00', '10:00 PM')`,
    );
    assert(
      legacyShiftRows.length === 0,
      "legacy 10:00 PM / 22:00:00 second_half shift timings still present in pricing_plans",
    );

    // Verify dynamic student active/inactive derivation from today's IST allocations + blacklisted override.
    const istToday = todayIST();
    const preTodayMe = await request<{ user: { status: string } }>("/auth/me", {
      token: studentB.token,
    });
    expectStatus(preTodayMe, 200, "studentB status before today booking");
    assert(
      preTodayMe.body.user.status === "inactive",
      `student with only future allocations should dynamically resolve to inactive, got ${preTodayMe.body.user.status}`,
    );

    const todayAvailability = await request<{
      seats: Array<{ id: number; seat_identifier: string }>;
    }>(
      `/seats/availability?start_date=${istToday}&pricing_plan_id=${dailyPlan.id}`,
    );
    if (
      todayAvailability.status === 200 &&
      Array.isArray(todayAvailability.body.seats) &&
      todayAvailability.body.seats.length > 0
    ) {
      const todayBooking = await createBooking(
        studentB.token,
        todayAvailability.body.seats[0].id,
        dailyPlan.id,
        istToday,
      );
      expectStatus(todayBooking, 201, "studentB books today daily pass");

      const activeMe = await request<{ user: { status: string } }>("/auth/me", {
        token: studentB.token,
      });
      expectStatus(activeMe, 200, "studentB /auth/me after today booking");
      assert(
        activeMe.body.user.status === "active",
        "student with completed today allocation must resolve to active in /auth/me",
      );

      const activeSearch = await request<{
        users: Array<{ id: number; status: string }>;
      }>(`/users?role=student&status=active&search=smoke-b-${suffix}`, {
        token: adminToken,
      });
      expectStatus(activeSearch, 200, "filter active students dynamically");
      assert(
        activeSearch.body.users.some(
          (u) => u.id === studentB.id && u.status === "active",
        ),
        "GET /users?status=active did not include student with today allocation",
      );

      expectStatus(
        await request(`/users/${studentB.id}/status`, {
          method: "PATCH",
          token: adminToken,
          body: { status: "blacklisted" },
        }),
        200,
        "blacklist student with today allocation",
      );
      const blacklistedDetail = await request<{ user: { status: string } }>(
        `/users/${studentB.id}`,
        { token: adminToken },
      );
      expectStatus(blacklistedDetail, 200, "get blacklisted student detail");
      assert(
        blacklistedDetail.body.user.status === "blacklisted",
        "blacklisted override must take precedence over today allocation",
      );

      expectStatus(
        await request(`/users/${studentB.id}/status`, {
          method: "PATCH",
          token: adminToken,
          body: { status: "inactive" },
        }),
        200,
        "un-blacklist student with today allocation",
      );
      const restoredDetail = await request<{ user: { status: string } }>(
        `/users/${studentB.id}`,
        { token: adminToken },
      );
      expectStatus(restoredDetail, 200, "get un-blacklisted student detail");
      assert(
        restoredDetail.body.user.status === "active",
        "un-blacklisted student with today allocation should resolve to active",
      );
    }

    // Verify login rate limiting (429 Too Many Requests + Retry-After + message JSON).
    let loginRateLimitHit: ApiResponse | null = null;
    for (let i = 0; i < 12; i += 1) {
      const attempt = await request("/auth/login", {
        method: "POST",
        body: { email: recoveryEmail, password: "WrongPassword123" },
      });
      if (attempt.status === 429) {
        loginRateLimitHit = attempt;
        break;
      }
      expectStatus(attempt, 401, `login rate limit warmup attempt ${i + 1}`);
    }
    assert(
      loginRateLimitHit !== null &&
        typeof loginRateLimitHit.body.message === "string" &&
        loginRateLimitHit.body.message.length > 0 &&
        Number(loginRateLimitHit.retryAfter) >= 1,
      "login endpoint did not enforce 429 Too Many Requests with Retry-After header",
    );

    console.log(
      "✅ Smoke checks passed: seed data, rate limits, composite indexes, password recovery, booking RBAC, student shift collisions, closure extensions and refunds, wallet deductions, reassignment, seat operations, capacity scaling, pagination, maintenance, and notices.",
    );
  } catch (error) {
    activeError = error;
  } finally {
    try {
      await cleanup();
    } catch (cleanupError) {
      console.error("Smoke cleanup failed:", cleanupError);
      activeError ||= cleanupError;
    }
    await pool.end();
  }

  if (activeError) throw activeError;
}

main().catch((error) => {
  console.error("❌ Smoke checks failed:", error);
  process.exitCode = 1;
});
