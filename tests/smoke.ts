import 'dotenv/config';
import pool from '../src/db';

const baseUrl = process.env.SMOKE_BASE_URL || 'http://localhost:5000/api';
const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const studentPassword = 'SmokePass!123';
const resetPassword = 'ResetPass!123';
const createdUserIds: number[] = [];
const subscriptionIds: number[] = [];
const closureIds: number[] = [];
const noticeIds: number[] = [];
const maintenanceIds: number[] = [];

type ApiResponse<T = Record<string, unknown>> = {
  status: number;
  body: T;
};

async function request<T = Record<string, unknown>>(
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {}
): Promise<ApiResponse<T>> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers: {
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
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
  return { status: response.status, body: body as T };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function expectStatus(result: ApiResponse, status: number, label: string): void {
  assert(result.status === status, `${label}: expected ${status}, got ${result.status}: ${JSON.stringify(result.body)}`);
}

function futureDate(offsetDays: number): string {
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

async function findAvailableSlot(count: number): Promise<{ date: string; seats: Array<{ id: number; seat_identifier: string }> }> {
  for (let offset = 3; offset <= 120; offset += 1) {
    const date = futureDate(offset);
    const [closures] = await pool.query<any[]>(
      'SELECT id FROM library_closures WHERE closure_date = ? LIMIT 1',
      [date]
    );
    if (closures.length) continue;
    const [allocations] = await pool.query<any[]>(
      'SELECT id FROM seat_allocations WHERE allocation_date = ? LIMIT 1',
      [date]
    );
    // A closure refunds every booking for its date, so test only on a date
    // with no existing allocations anywhere in the library.
    if (allocations.length) continue;

    const result = await request<{ seats: Array<{ id: number; seat_identifier: string }> }>(
      `/seats/availability?start_date=${date}&end_date=${date}&shift=full`
    );
    expectStatus(result, 200, `seat availability for ${date}`);
    if (result.body.seats.length >= count) {
      return { date, seats: result.body.seats.slice(0, count) };
    }
  }
  throw new Error(`Could not find an open date with ${count} available seats in the next 120 days.`);
}

async function registerStudent(email: string, name: string): Promise<{ id: number; token: string }> {
  const result = await request<{ token: string; user: { id: number } }>('/auth/register', {
    method: 'POST',
    body: { name, email, password: studentPassword },
  });
  expectStatus(result, 201, 'student registration');
  createdUserIds.push(result.body.user.id);
  return { id: result.body.user.id, token: result.body.token };
}

async function createBooking(
  token: string,
  seatId: number,
  planId: number,
  date: string,
  useWalletCredit = false
): Promise<ApiResponse<{ subscription: { id: number; amount_paid: number | string; wallet_discount: number | string } }>> {
  const result = await request<{ subscription: { id: number; amount_paid: number | string; wallet_discount: number | string } }>('/bookings', {
    method: 'POST',
    token,
    body: {
      seat_id: seatId,
      pricing_plan_id: planId,
      start_date: date,
      end_date: date,
      shift: 'full',
      ...(useWalletCredit ? { use_wallet_credit: true } : {}),
    },
  });
  if (result.status === 201) subscriptionIds.push(result.body.subscription.id);
  return result;
}

async function cleanup(): Promise<void> {
  if (createdUserIds.length === 0) return;
  const ids = createdUserIds;
  if (closureIds.length) await pool.query('DELETE FROM library_closures WHERE id IN (?)', [closureIds]);
  if (noticeIds.length) await pool.query('DELETE FROM notices WHERE id IN (?)', [noticeIds]);
  if (maintenanceIds.length) await pool.query('DELETE FROM maintenance_requests WHERE id IN (?)', [maintenanceIds]);
  await pool.query('DELETE FROM password_resets WHERE user_id IN (?)', [ids]);
  await pool.query('DELETE FROM wallet_transactions WHERE user_id IN (?)', [ids]);
  if (subscriptionIds.length) {
    await pool.query('DELETE FROM seat_allocations WHERE subscription_id IN (?)', [subscriptionIds]);
    await pool.query('DELETE FROM subscriptions WHERE id IN (?)', [subscriptionIds]);
  }
  await pool.query('DELETE FROM users WHERE id IN (?)', [ids]);
}

async function main(): Promise<void> {
  let activeError: unknown;
  try {
    const adminEmail = process.env.SMOKE_ADMIN_EMAIL || 'admin@library.com';
    const adminPassword = process.env.SMOKE_ADMIN_PASSWORD || 'Admin@123';
    const adminLogin = await request<{ token: string }>('/auth/login', {
      method: 'POST',
      body: { email: adminEmail, password: adminPassword },
    });
    expectStatus(adminLogin, 200, 'admin login (set SMOKE_ADMIN_PASSWORD if the seed admin password was customized)');
    const adminToken = adminLogin.body.token;

    const managerEmail = `smoke-manager-${suffix}@example.test`;
    const managerCreation = await request<{ user: { id: number } }>('/auth/register-manager', {
      method: 'POST',
      token: adminToken,
      body: { name: 'Smoke Manager', email: managerEmail, password: studentPassword },
    });
    expectStatus(managerCreation, 201, 'admin creates manager');
    const managerId = managerCreation.body.user.id;
    createdUserIds.push(managerId);
    const managerLogin = await request<{ token: string }>('/auth/login', {
      method: 'POST',
      body: { email: managerEmail, password: studentPassword },
    });
    expectStatus(managerLogin, 200, 'manager login');
    const managerToken = managerLogin.body.token;

    const studentA = await registerStudent(`smoke-a-${suffix}@example.test`, 'Smoke Student A');
    const studentB = await registerStudent(`smoke-b-${suffix}@example.test`, 'Smoke Student B');

    const plansResult = await request<{ plans: Array<{ id: number; duration_type: string; shift_type: string; price: number | string }> }>('/pricing-plans');
    expectStatus(plansResult, 200, 'list pricing plans');
    const dailyPlan = plansResult.body.plans.find((plan) => plan.duration_type === 'daily' && plan.shift_type === 'full');
    assert(dailyPlan, 'seeded daily full-day pricing plan is missing');

    const seatsResult = await request<{ seats: Array<{ id: number; seat_identifier: string }> }>('/seats', { token: managerToken });
    expectStatus(seatsResult, 200, 'manager lists seats');
    const seatIds = new Map(seatsResult.body.seats.map((seat) => [seat.seat_identifier, seat.id]));
    for (const name of ['C1', 'C2', 'C3', 'C4', 'C5', 'C20']) {
      assert(seatIds.has(name), `seeded seat ${name} is missing`);
    }

    const bookingBody = {
      seat_id: seatIds.get('C1'),
      pricing_plan_id: dailyPlan.id,
      start_date: futureDate(4),
      end_date: futureDate(4),
      shift: 'full',
    };
    for (const [label, token] of [['admin', adminToken], ['manager', managerToken]] as const) {
      expectStatus(await request('/bookings', { method: 'POST', token, body: bookingBody }), 403, `${label} booking RBAC`);
      expectStatus(await request('/bookings/my', { token }), 403, `${label} own bookings RBAC`);
    }

    // A closure should remove an existing allocation and credit the student at the daily full-day rate.
    const closureSlot = await findAvailableSlot(1);
    const closureDate = closureSlot.date;
    const closureBooking = await createBooking(studentA.token, closureSlot.seats[0].id, dailyPlan.id, closureDate);
    expectStatus(closureBooking, 201, 'create booking for closure credit');
    const closureResult = await request<{ closure_id: number; allocations_removed: number }>('/closures', {
      method: 'POST',
      token: managerToken,
      body: { closure_date: closureDate, reason: `Smoke closure ${suffix}` },
    });
    expectStatus(closureResult, 201, 'manager creates closure');
    closureIds.push(closureResult.body.closure_id);
    assert(closureResult.body.allocations_removed === 1, 'closure should remove the test booking allocation');
    const balanceAfterClosure = await request<{ credit_balance: string | number }>('/wallet/balance', { token: studentA.token });
    expectStatus(balanceAfterClosure, 200, 'wallet balance after closure credit');
    const dailyPrice = Number(dailyPlan.price);
    assert(Number(balanceAfterClosure.body.credit_balance) === dailyPrice, 'closure credit did not match the daily full-day price');

    // Closure dates must reject new bookings; then validate wallet deduction and persisted transaction.
    expectStatus(await createBooking(studentA.token, seatIds.get('C2')!, dailyPlan.id, closureDate), 409, 'booking on closed date');
    const walletSlot = await findAvailableSlot(1);
    const walletBooking = await createBooking(studentA.token, walletSlot.seats[0].id, dailyPlan.id, walletSlot.date, true);
    expectStatus(walletBooking, 201, 'booking with wallet credit');
    assert(Number(walletBooking.body.subscription.wallet_discount) === dailyPrice, 'wallet discount should consume the available credit');
    assert(Number(walletBooking.body.subscription.amount_paid) === 0, 'wallet-credit booking should save zero amount_paid');
    const balanceAfterBooking = await request<{ credit_balance: string | number }>('/wallet/balance', { token: studentA.token });
    expectStatus(balanceAfterBooking, 200, 'wallet balance after booking deduction');
    assert(Number(balanceAfterBooking.body.credit_balance) === 0, 'booking did not deduct wallet credit');
    const [deductions] = await pool.query<any[]>(
      `SELECT amount FROM wallet_transactions WHERE user_id = ? AND type = 'booking_deduction' ORDER BY id DESC LIMIT 1`,
      [studentA.id]
    );
    assert(deductions.length === 1 && Number(deductions[0].amount) === dailyPrice, 'booking_deduction transaction is missing or incorrect');

    // Reassignment must reject conflicts and move all future allocations when clear.
    const reassignSlot = await findAvailableSlot(3);
    const reassignDate = reassignSlot.date;
    const originalSeatBooking = await createBooking(studentA.token, reassignSlot.seats[0].id, dailyPlan.id, reassignDate);
    expectStatus(originalSeatBooking, 201, 'create booking for reassignment');
    const blockingBooking = await createBooking(studentB.token, reassignSlot.seats[1].id, dailyPlan.id, reassignDate);
    expectStatus(blockingBooking, 201, 'create booking that blocks reassignment');
    const subId = originalSeatBooking.body.subscription.id;
    expectStatus(await request(`/bookings/${subId}/reassign`, {
      method: 'POST', token: managerToken, body: { new_seat_id: reassignSlot.seats[1].id },
    }), 409, 'conflicting reassignment');
    const reassigned = await request<{ new_seat_id: number; allocations_moved: number }>(`/bookings/${subId}/reassign`, {
      method: 'POST', token: managerToken, body: { new_seat_id: reassignSlot.seats[2].id },
    });
    expectStatus(reassigned, 200, 'conflict-free reassignment');
    assert(reassigned.body.new_seat_id === reassignSlot.seats[2].id && reassigned.body.allocations_moved === 1, 'reassignment did not move the expected allocation');

    // Seat operational toggle is staff-only and accepts both values.
    expectStatus(await request(`/seats/${seatIds.get('C20')}/operational`, {
      method: 'PATCH', token: managerToken, body: { is_operational: false },
    }), 200, 'manager disables seat');
    expectStatus(await request(`/seats/${seatIds.get('C20')}/operational`, {
      method: 'PATCH', token: adminToken, body: { is_operational: true },
    }), 200, 'admin restores seat');

    // Maintenance lifecycle and staff RBAC.
    const maintenance = await request<{ request_id: number }>('/maintenance', {
      method: 'POST', token: studentA.token,
      body: { seat_id: seatIds.get('C20'), issue_description: `Smoke maintenance issue ${suffix}` },
    });
    expectStatus(maintenance, 201, 'student submits maintenance request');
    maintenanceIds.push(maintenance.body.request_id);
    expectStatus(await request('/maintenance', { token: studentA.token }), 403, 'student cannot list maintenance queue');
    const maintenanceList = await request<{ maintenance_requests: Array<{ id: number }> }>('/maintenance', { token: managerToken });
    expectStatus(maintenanceList, 200, 'manager lists maintenance queue');
    assert(maintenanceList.body.maintenance_requests.some((item) => item.id === maintenance.body.request_id), 'new maintenance request is missing from staff queue');
    expectStatus(await request(`/maintenance/${maintenance.body.request_id}/resolve`, { method: 'PATCH', token: managerToken }), 200, 'manager resolves maintenance request');

    // Global and user-tagged notices are scoped correctly.
    const globalNotice = await request<{ notice_id: number }>('/notices', {
      method: 'POST', token: managerToken, body: { title: 'Smoke Global', content: `Broadcast ${suffix}` },
    });
    expectStatus(globalNotice, 201, 'manager publishes global notice');
    noticeIds.push(globalNotice.body.notice_id);
    const personalNotice = await request<{ notice_id: number }>('/notices', {
      method: 'POST', token: adminToken,
      body: { title: 'Smoke Personal', content: `Tagged ${suffix}`, target_user_id: studentA.id },
    });
    expectStatus(personalNotice, 201, 'admin publishes targeted notice');
    noticeIds.push(personalNotice.body.notice_id);
    const aNotices = await request<{ notices: Array<{ id: number }> }>('/notices', { token: studentA.token });
    const bNotices = await request<{ notices: Array<{ id: number }> }>('/notices', { token: studentB.token });
    expectStatus(aNotices, 200, 'student receives notices');
    expectStatus(bNotices, 200, 'second student receives notices');
    assert(aNotices.body.notices.some((notice) => notice.id === globalNotice.body.notice_id), 'student A did not receive global notice');
    assert(aNotices.body.notices.some((notice) => notice.id === personalNotice.body.notice_id), 'targeted notice was not delivered to its user');
    assert(bNotices.body.notices.some((notice) => notice.id === globalNotice.body.notice_id), 'student B did not receive global notice');
    assert(!bNotices.body.notices.some((notice) => notice.id === personalNotice.body.notice_id), 'targeted notice leaked to another user');
    expectStatus(await request(`/notices/${personalNotice.body.notice_id}`, { method: 'DELETE', token: managerToken }), 200, 'manager deletes notice');
    noticeIds.splice(noticeIds.indexOf(personalNotice.body.notice_id), 1);

    // Forgot-password returns the same status for known, unknown, and malformed email input.
    expectStatus(await request('/auth/forgot-password', { method: 'POST', body: { email: `smoke-a-${suffix}@example.test` } }), 200, 'forgot password for known user');
    expectStatus(await request('/auth/forgot-password', { method: 'POST', body: { email: `missing-${suffix}@example.test` } }), 200, 'forgot password for unknown user');
    expectStatus(await request('/auth/forgot-password', { method: 'POST', body: {} }), 200, 'forgot password for malformed input');
    const [resetRows] = await pool.query<any[]>(
      'SELECT token, expires_at FROM password_resets WHERE user_id = ? LIMIT 1',
      [studentA.id]
    );
    assert(resetRows.length === 1, 'forgot-password did not persist a reset token');
    assert(new Date(resetRows[0].expires_at).getTime() > Date.now(), 'password reset token is already expired');
    expectStatus(await request('/auth/reset-password', {
      method: 'POST', body: { token: resetRows[0].token, password: resetPassword },
    }), 200, 'reset password');
    expectStatus(await request('/auth/login', {
      method: 'POST', body: { email: `smoke-a-${suffix}@example.test`, password: resetPassword },
    }), 200, 'login after password reset');
    expectStatus(await request('/auth/reset-password', {
      method: 'POST', body: { token: resetRows[0].token, password: studentPassword },
    }), 400, 'reset token is single-use');

    console.log('✅ Smoke checks passed: seed data, password recovery, booking RBAC, closures/refunds, wallet deductions, reassignment, seat operations, maintenance, and notices.');
  } catch (error) {
    activeError = error;
  } finally {
    try {
      await cleanup();
    } catch (cleanupError) {
      console.error('Smoke cleanup failed:', cleanupError);
      activeError ||= cleanupError;
    }
    await pool.end();
  }

  if (activeError) throw activeError;
}

main().catch((error) => {
  console.error('❌ Smoke checks failed:', error);
  process.exitCode = 1;
});
