# Library Management System — Backend & Database Specifications (`backend-specs.md`)

## 1. Backend Overview & Tech Stack
REST API and transactional booking engine (`study-space-backend`) for a study space library with dynamically scalable cubicles (default seeded `C1`–`C20`, admin-adjustable from `1` to `500`), built with strict zero-ORM and native validation boundaries.

- **Runtime & Framework:** Node.js, Express.js, TypeScript (executed via `tsx` — **never** `ts-node-dev`).
- **Repositories:**
  - **Backend Repository:** [study-space-backend](https://github.com/Abhishek-Kujur/study-space-backend) (`https://github.com/Abhishek-Kujur/study-space-backend`)
  - **Frontend Repository:** [study-space-frontend](https://github.com/Abhishek-Kujur/study-space-frontend) (`https://github.com/Abhishek-Kujur/study-space-frontend`)
- **Database & Driver:** MySQL (`library_management`) using `mysql2/promise` with raw parameterized SQL queries and ACID transactions.
- **Security & Auth:** `jsonwebtoken` (JWT Bearer authentication) and `bcrypt` (password hashing).
- **Strict Dependency Constraints:**
  - **NO** heavy ORMs (Prisma, TypeORM, Sequelize).
  - **NO** Zod (`zod`) — use native TypeScript request validation.
  - **NO** external SMTP/email dependencies in dev (password reset URLs log directly to the backend console).

### Deployment and local defaults

- **`DB_SSL`:** Set to `true` to enable TLS for MySQL with `rejectUnauthorized: false`. This setting encrypts traffic and disables server certificate verification. When false or unset, SSL stays disabled for local MySQL. The API pool, migration, seed, demo seed, and schema initializer all honor this setting.
- **`CORS_ORIGIN`:** Set an exact browser origin or a comma-separated list, for example `https://study-space.vercel.app,http://localhost:3000`. Express echoes the request origin only if it matches the list. If the list is empty in development, it uses `FRONTEND_URL` or `http://localhost:3000`. Production requires an explicit list to allow cross-origin browser access.
- **`GET /api/health`:** Public in all environments. Returns HTTP 200 with `status: 'ok'` and an ISO 8601 UTC `timestamp`. This endpoint checks that the API is responding without requiring authentication or a database connection.

---

## 2. Role-Based Access Control (RBAC) & Middleware Security

### Live Middleware Revocation & Rate Limiting (`src/middleware/auth.ts`, `src/middleware/rateLimiter.ts`)
Every protected route runs `authenticate`, which verifies the JWT and immediately queries MySQL (`SELECT id, role, status, deleted_at FROM users WHERE id = ?`):
- Rejects requests with `403 Forbidden` if `status === 'blacklisted'` or `deleted_at IS NOT NULL` (instant revocation without waiting for JWT expiration).
- `authorizeRoles(...roles)` enforces role-level access control per endpoint.
- Self-action guards prevent any `admin` or `manager` from blacklisting or soft-deleting their own account (`targetId === req.user.id` returns `400 Bad Request`).
- **In-Memory Sliding-Window Rate Limiting (`rateLimiter.ts`):** Zero-dependency limiter with periodic `.unref()` bucket cleanup protects public auth endpoints and returns `429 Too Many Requests` with JSON `{ message }` and `Retry-After` header:
  - `POST /api/auth/login`: max `10` requests per `15` minutes per client IP.
  - `POST /api/auth/forgot-password`: max `3` requests per `15` minutes per client IP and per normalized email (protecting Resend's 100 emails/day free tier).
  - Production sets `app.set('trust proxy', 1)` so `req.ip` resolves behind Render's proxy.

### RBAC Permission Matrix

| Capability / Endpoint Action | Student (`student`) | Manager (`manager`) | Admin (`admin`) |
| :--- | :---: | :---: | :---: |
| **Book Cubicles & View Own Subscriptions** | Yes | **No (403)** | **No (403)** |
| **Self-Service Change Seat (`change-seat`)** | Yes (Owner) | **No (403)** | **No (403)** |
| **View Wallet Ledger & Request Refund Payout** | Yes | **No (403)** | **No (403)** |
| **Submit Seat Maintenance Request** | Yes | **No (403)** | **No (403)** |
| **Change Own Password (`change-password`)** | Yes | Yes | Yes |
| **Read Seats, Closures & Relevant Notices** | Yes | Yes | Yes |
| **Blacklist Students** | **No (403)** | Yes | Yes |
| **Un-blacklist Students** | **No (403)** | **No (403)** | Yes |
| **Blacklist / Un-blacklist Staff** | **No (403)** | **No (403)** | Yes |
| **Soft-Delete Students or Staff** | **No (403)** | **No (403)** | Yes |
| **Create Manager Accounts** | **No (403)** | **No (403)** | Yes |
| **Mark Library Closures (Auto-Refund)** | **No (403)** | Yes | Yes |
| **Approve / Reject Refund Payouts** | **No (403)** | Yes | Yes |
| **Toggle Seat `is_operational` & Reassign** | **No (403)** | Yes | Yes |
| **Manage Cubicle Capacity (`POST /api/seats/capacity`)** | **No (403)** | **No (403)** | Yes |
| **Publish / Delete Notices (Global/Tagged)** | **No (403)** | Yes | Yes |
| **Resolve Maintenance Requests** | **No (403)** | Yes | Yes |
| **Edit Pricing Plans & Shift Timings** | **No (403)** | **No (403)** | Yes |

---

## 3. MySQL Database Schema (`library_management`)

Managed via idempotent scripts (`npm run db:init`, `npm run db:migrate`, `npm run db:seed`, `npm run db:seed-demo`).

1. **`users`**
   - `id` (`INT, PK, AUTO_INCREMENT`)
   - `name` (`VARCHAR(100)`)
   - `email` (`VARCHAR(150), UNIQUE`)
   - `password_hash` (`VARCHAR(255)`)
   - `role` (`ENUM('student', 'manager', 'admin') DEFAULT 'student'`)
   - `status` (`ENUM('active', 'inactive', 'blacklisted') DEFAULT 'active'`)
   - `credit_balance` (`DECIMAL(10, 2) NOT NULL DEFAULT 0.00`)
   - `deleted_at` (`DATETIME NULL`) — Soft-delete timestamp preserving historical FK integrity
   - `created_at` (`TIMESTAMP`)

2. **`pricing_plans`**
   - `id` (`INT, PK, AUTO_INCREMENT`)
   - `name` (`VARCHAR(100)`) — e.g., `"Daily — Full Day"`, `"Monthly — First Half"`
   - `duration_type` (`ENUM('daily', 'weekly', 'monthly')`)
   - `shift_type` (`ENUM('full', 'first_half', 'second_half')`)
   - `price` (`DECIMAL(10, 2)`)
   - `start_time` (`VARCHAR(20) NULL`) — `'08:00 AM'` (Full / 1st Half) or `'02:00 PM'` (2nd Half)
   - `end_time` (`VARCHAR(20) NULL`) — `'08:00 PM'` (Full / 2nd Half) or `'02:00 PM'` (1st Half)

   Seeded default schedule (`npm run db:seed`, using `INSERT IGNORE` so manual Admin edits are never overwritten):

   | Tier | Duration | Shift | Price (INR) | Start Time | End Time |
   | :--- | :--- | :--- | ---: | :--- | :--- |
   | **Daily — Full Day** | 1 Day | `full` | ₹180.00 | 08:00 AM | 08:00 PM |
   | **Weekly — First Half** | 7 Days | `first_half` | ₹550.00 | 08:00 AM | 02:00 PM |
   | **Weekly — Second Half** | 7 Days | `second_half` | ₹550.00 | 02:00 PM | 08:00 PM |
   | **Weekly — Full Day** | 7 Days | `full` | ₹1,050.00 | 08:00 AM | 08:00 PM |
   | **Monthly — First Half** | 30 Days | `first_half` | ₹1,800.00 | 08:00 AM | 02:00 PM |
   | **Monthly — Second Half** | 30 Days | `second_half` | ₹1,800.00 | 02:00 PM | 08:00 PM |
   | **Monthly — Full Day** | 30 Days | `full` | ₹3,500.00 | 08:00 AM | 08:00 PM |

3. **`seats`**
   - `id` (`INT, PK, AUTO_INCREMENT`)
   - `seat_identifier` (`VARCHAR(10), UNIQUE`, aliased as `seat_number`) — sequentially generated `C1` through `CN` (default seeded `C1`–`C20`, scalable up to `500`)
   - `is_operational` (`BOOLEAN DEFAULT TRUE`)

4. **`subscriptions`**
   - `id` (`INT, PK, AUTO_INCREMENT`)
   - `user_id` (`INT, FK -> users.id`)
   - `seat_id` (`INT, FK -> seats.id`)
   - `pricing_plan_id` (`INT, FK -> pricing_plans.id`)
   - `shift` (`ENUM('full', 'first_half', 'second_half')`)
   - `start_date` (`DATE`)
   - `end_date` (`DATE`)
   - `amount_paid` (`DECIMAL(10, 2) NOT NULL DEFAULT 0.00`)
   - `status` (`ENUM('active', 'expired', 'cancelled') DEFAULT 'active'`)
   - `created_at` (`TIMESTAMP`)

5. **`seat_allocations`**
   - `id` (`INT, PK, AUTO_INCREMENT`)
   - `subscription_id` (`INT, FK -> subscriptions.id ON DELETE CASCADE`)
   - `seat_id` (`INT, FK -> seats.id`)
   - `allocation_date` (`DATE`)
   - `shift` (`ENUM('full', 'first_half', 'second_half')`)

6. **`password_resets`**
   - `id` (`INT, PK, AUTO_INCREMENT`)
   - `user_id` (`INT, FK -> users.id ON DELETE CASCADE`)
   - `token` (`VARCHAR(255), UNIQUE`)
   - `expires_at` (`DATETIME`)
   - `created_at` (`TIMESTAMP`)

7. **`library_closures`**
   - `id` (`INT, PK, AUTO_INCREMENT`)
   - `closure_date` (`DATE, UNIQUE`)
   - `reason` (`VARCHAR(255)`)
   - `created_by` (`INT, FK -> users.id`)
   - `created_at` (`TIMESTAMP`)

8. **`wallet_transactions`**
   - `id` (`INT, PK, AUTO_INCREMENT`)
   - `user_id` (`INT, FK -> users.id`)
   - `amount` (`DECIMAL(10, 2)`)
   - `type` (`ENUM('closure_credit', 'booking_deduction', 'refund_payout')`)
   - `status` (`ENUM('completed', 'pending_payout', 'rejected')`)
   - `description` (`VARCHAR(255)`)
   - `created_at` (`TIMESTAMP`)

9. **`notices`**
   - `id` (`INT, PK, AUTO_INCREMENT`)
   - `title` (`VARCHAR(150)`)
   - `content` (`TEXT`)
   - `target_user_id` (`INT NULL, FK -> users.id ON DELETE CASCADE`) — `NULL` broadcasts to all students
   - `created_by` (`INT, FK -> users.id`)
   - `created_at` (`TIMESTAMP`)

10. **`maintenance_requests`**
    - `id` (`INT, PK, AUTO_INCREMENT`)
    - `seat_id` (`INT, FK -> seats.id`)
    - `user_id` (`INT, FK -> users.id`)
    - `issue_description` (`TEXT`)
    - `status` (`ENUM('open', 'resolved') DEFAULT 'open'`)
    - `created_at` (`TIMESTAMP`)

### Scaling Indexes & Normalization (`schema.sql`, `src/scripts/migrate.ts`)
`npm run db:migrate` idempotently normalizes any legacy `second_half` `end_time` rows (`'22:00:00'` -> `'20:00:00'` and `'10:00 PM'` -> `'08:00 PM'`), inspects `information_schema.STATISTICS`, and creates missing InnoDB composite and full-text indexes (`CREATE INDEX` / `CREATE FULLTEXT INDEX`):
- `idx_alloc_seat_date_shift` on `seat_allocations(seat_id, allocation_date, shift)` (also in `schema.sql`) — optimizes seat-first collision checks and seat availability filters.
- `idx_alloc_sub_date` on `seat_allocations(subscription_id, allocation_date)` (also in `schema.sql`) — accelerates remaining-date seat changes and reassignments.
- `idx_allocations_date_seat_shift` on `seat_allocations(allocation_date, seat_id, shift)` — narrows date-first closure cleanup and range scans.
- `idx_sub_user_dates` / `idx_subscriptions_user_dates` on `subscriptions(user_id, start_date, end_date)` (also in `schema.sql`) — accelerates student subscription timelines and history queries.
- `idx_subscriptions_created_at` on `subscriptions(created_at)` — eliminates table scan + filesort on paginated `GET /api/bookings` ordered newest-first.
- `idx_users_role_deleted_created` on `users(role, deleted_at, created_at)` — accelerates paginated student/staff directory queries sorted by creation time.
- `FULLTEXT INDEX ft_users_name_email` on `users(name, email)` — accelerates student directory and notice recipient searches via `MATCH ... AGAINST (... IN BOOLEAN MODE)`.

---

## 4. Core Business Logic & ACID Transaction Rules

### A. Booking Engine, Closure-Skipping Schedule & Shift Collisions (`POST /api/bookings`)
- **Role & Operational Checks:** Rejects `admin` and `manager` with `403 Forbidden`; rejects non-operational seats (`is_operational = FALSE`).
- **Closed Start Date & Server-Calculated `end_date`:**
  - Students submit a seat, an active `pricing_plan_id`, a matching shift, and a `start_date`.
  - A closed `start_date` returns **`409 Conflict`**.
  - The server always calculates `end_date` (even if an older client submits one) based on the tier's required active study days:

    | Tier | Active study days |
    | :--- | ---: |
    | Daily (Full Day only) | 1 |
    | Weekly | 7 |
    | Monthly | 30 |

  - Starting on `start_date`, the server counts open dates until the tier's active day total is reached, skipping any scheduled closures in `library_closures` and setting the final open date as `end_date`.
  - *Example:* A Weekly pass with 2 scheduled closures in the window spans 9 calendar days and reserves exactly 7 `seat_allocations` rows.
- **Transactional Locking & Cubicle Shift Collision Matrix:**
  - Inside a single MySQL transaction, the server locks the plan, closure schedule, student row, seat, and relevant `seat_allocations` (`SELECT ... FOR UPDATE`) across the resolved open dates:
    - `full` conflicts with `full`, `first_half`, and `second_half`.
    - `first_half` conflicts with `first_half` and `full` (compatible with `second_half`).
    - `second_half` conflicts with `second_half` and `full` (compatible with `first_half`).
  - A conflict on any active date returns **`409 Conflict`**.
- **Student Self-Collision Rules (Existing Passes Check):**
  - The booking transaction locks the student row to serialize concurrent requests across cubicles and checks actual allocations for confirmed subscriptions on the requested open dates (including upcoming allocations):
    - Returns **`409 Conflict`** if any requested date is already covered by a **Full Day** pass or **both halves**.
    - Returns **`409 Conflict`** for a **duplicate half-shift** or any overlap with a requested **Weekly or Monthly Full Day** pass.
    - **Allows** a **complementary half-shift** (`first_half` + `second_half`), subject to cubicle availability.
    - **Allows** a **Daily — Full Day** pass to overlap one existing half-shift on an open date across multiple dates with **no separate day cap** (standard full-day cubicle collision rules still apply).
- **Wallet Credit Deduction:** When `use_wallet_credit: true` is passed, `discount = Math.min(plan.price, user.credit_balance)` is deducted from `users.credit_balance`, logged as `'booking_deduction'` in `wallet_transactions`, and subtracted from `subscriptions.amount_paid` inside the same transaction.
- **Immediate Status Sync:** Inside the same booking transaction, if the reserved `allocation_dates` include today's IST date (`todayIST()`), the student's `users.status` is updated to `'active'` (`WHERE id = ? AND status != 'blacklisted'`).
- **Student Bookings Response (`GET /api/bookings/my`):** Returns each subscription's dates in `YYYY-MM-DD` format along with its remaining `allocation_dates` (`allocation_date >= todayIST()`) for the dashboard.

### B. Availability & Closures Endpoints
- **New Booking Availability (`GET /api/seats/availability`):**
  - Call `GET /api/seats/availability?start_date=YYYY-MM-DD&pricing_plan_id=ID` (or pass `duration_type` and `shift` with `start_date`).
  - Uses the exact same closure-skipping schedule and cubicle collision rules as `POST /api/bookings` (student self-overlap is enforced in the authenticated booking transaction).
  - Returns `query.end_date`, `query.active_days`, `query.closed_days_skipped`, and `query.allocation_dates`. A closed `start_date` returns **`409 Conflict`**.
- **Seat-Change Availability:** For an existing subscription's seat change, pass the explicit remaining `start_date`, `end_date`, and `shift` to check availability within its already-booked window.
- **Closures Format (`GET /api/closures`):** Returns `closure_date` as a calendar date string in `YYYY-MM-DD` format.

### C. Library Closures & Automatic Credit Calculation (`POST /api/closures`)
A closure recorded **after** a booking is created uses the automatic wallet credit workflow inside a single ACID transaction:
1. Inserts each closed date into `library_closures`.
2. Queries and deletes all `seat_allocations` matching `allocation_date`.
3. Reads the current **Daily Full-Day** base rate ($R_{\text{daily}}$) from `pricing_plans` and credits each affected student's `users.credit_balance`:
   - `full` shift booking: $+R_{\text{daily}}$
   - `first_half` or `second_half` booking: $+\frac{R_{\text{daily}}}{2}$
4. Inserts a `'closure_credit'` audit record into `wallet_transactions`.

### D. Wallet Refund Redemption & Payouts
- **Student Request (`POST /api/wallet/redeem`):** Atomically deducts the student's full `credit_balance` ($> 0$) and creates a `wallet_transactions` row (`type: 'refund_payout'`, `status: 'pending_payout'`).
- **Staff Fulfillment (`PATCH /api/wallet/payouts/:id`):** Updates status to `'completed'` (settled externally) or `'rejected'` (atomically refunds the amount back to `users.credit_balance`).

### E. Seat Switching & Reassignment
- **Student Self-Service (`POST /api/bookings/:id/change-seat`):** Verifies student ownership (`subscription.user_id === req.user.id`), checks `new_seat_id` is operational, locks future slots (`allocation_date >= todayIST()`) via `FOR UPDATE` (returning `409 Conflict` if occupied), and updates `seat_allocations` (`allocation_date >= todayIST()`) and `subscriptions.seat_id`.
- **Staff Reassignment (`POST /api/bookings/:id/reassign`):** Allows `manager` or `admin` to move remaining allocations (`allocation_date >= todayIST()`) of an active subscription to an operational, conflict-free cubicle inside an ACID transaction.

### F. Password Management
- **Authenticated Change (`POST /api/auth/change-password`):** Verifies `currentPassword` against `users.password_hash` (`401` on mismatch), enforces `newPassword !== currentPassword` (`400`), and updates `password_hash`.
- **Password recovery (`POST /api/auth/forgot-password`):** For a matching account, replace prior reset tokens in one transaction and insert a new token with a 15-minute database expiry. The endpoint returns the same generic `200 OK` for all requests.
- **Delivery:** Production uses Node's built-in `fetch` to send through Resend. Configure `NODE_ENV=production`, `FRONTEND_URL` as the public HTTPS frontend URL, `RESEND_API_KEY`, and `EMAIL_FROM` from a verified sending domain. The URL defaults to `http://localhost:3000` locally. The sender fallback is Resend's test address `onboarding@resend.dev`. Development logs the link to the backend console. Production logs delivery failures without including the link.
- **Password reset (`POST /api/auth/reset-password`):** The database checks `expires_at > NOW()`. The password update and token deletion commit together so a link can be redeemed only once.

### G. Server-Side Pagination, Dynamic User Status, Numeric Seat Ordering & Dynamic Cubicle Capacity
- **Paginated & Searchable Users (`GET /api/users`, `GET /api/users/:id`, `POST /api/auth/login`, `GET /api/auth/me`):**
  - Accepts optional `?role=student|staff|manager|admin`, `?status=active|inactive|blacklisted`, `?search=`, `?page=`, and `?limit=` (default `50`, max `200`).
  - Dynamic student status derivation (`src/utils/userStatus.ts`): explicit `status = 'blacklisted'` is always preserved as an override and non-student staff retain their stored `users.status`, while non-blacklisted students dynamically evaluate to `'active'` when they have a completed `seat_allocations` row for today's IST date (`todayIST()`) or `'inactive'` otherwise (used identically across `SELECT` projections and `GET /api/users?status=` filters).
  - Search strategy: sanitizes `BOOLEAN MODE` operators (`[+\-><()~*"@]`); when alphanumeric tokens with length `>= 3` are present, executes `MATCH(name, email) AGAINST (? IN BOOLEAN MODE)` with `+token*` prefix terms alongside prefix `email LIKE ?` (`${trimmed}%`); for shorter 1–2 character queries, uses prefix `(name LIKE ? OR email LIKE ?)` (`${trimmed}%`) to avoid full-table wildcard scans.
  - When `page` is provided, returns `{ data, pagination: { page, limit, total, totalPages } }`.
  - When `page` is omitted, preserves the backwards-compatible `{ users }` array response (and honors optional `limit` for lightweight async autocomplete lookups).
- **Paginated & Searchable Bookings (`GET /api/bookings`):**
  - Supports optional `?page=&limit=&search=` alongside `payment_status`, `shift`, `seat_id`, and `user_id` (`search` matches user name/email, cubicle identifier, or plan name).
  - When `page` is provided, returns `{ data, pagination: { page, limit, total, totalPages } }`; when omitted, preserves `{ count, bookings }`.
- **Natural Numeric Seat Ordering (`GET /api/seats` & `GET /api/seats/availability`):**
  - Orders seats numerically by `CAST(SUBSTRING(seat_identifier, 2) AS UNSIGNED) ASC` so multi-digit cubicles sort naturally (`C1`, `C2`, ..., `C10`, ...).
- **Dynamic Cubicle Capacity Control (`POST /api/seats/capacity`):**
  - Protected by `authenticate` and `authorizeRoles('admin')`; validates integer `target_count` between `1` and `500` (`422` otherwise).
  - Inside an ACID transaction (`FOR UPDATE` on `seats`):
    - **Scale Up (`target_count > previous_count`):** Bulk-inserts sequential operational cubicles (`C{current + 1}` through `C{target_count}`).
    - **Scale Down (`target_count < previous_count`):** Iterates from the highest cubicle number down to `target_count + 1`. Checks `seat_allocations`, `subscriptions`, and `maintenance_requests`; deletes unused cubicles and stops immediately if any existing booking or maintenance history is found, returning a clear `warning` identifying the blocking cubicle.
  - Returns `{ previous_count, current_count, added, removed, warning }`.