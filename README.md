# StudySpace Library — Backend API

Express 5 + TypeScript + MySQL 8 backend API for study cubicle booking, shifts, wallets, payments, attendance, and reporting.

## Quick Start

1. Copy `.env.example` to `.env` and fill in database credentials, `JWT_SECRET`, and `SEED_ADMIN_PASSWORD`.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Run versioned migrations:
   ```bash
   npm run db:migrate
   ```
4. Seed initial admin, seats (`C1`–`C20`), and pricing plans:
   ```bash
   npm run db:seed
   ```
5. Start development server:
   ```bash
   npm run dev
   ```

## Scripts

- `npm run typecheck` — TypeScript check (`tsc --noEmit`)
- `npm run build` — Compile to `dist/`
- `npm test` — Run Vitest suite (`RUN_LIVE_DB_TESTS=true` enables live MySQL checks)
- `npm run db:migrate` — Apply pending SQL migrations in `migrations/`
- `npx tsx src/scripts/send-renewal-reminders.ts` — Send 3-day & 1-day renewal reminders
- `npx tsx src/scripts/retention-cleanup.ts` — Clear expired resets & anonymize stale deleted users

## API Versioning

All routes are mounted at both `/api/*` and `/api/v1/*`. See `../docs/openapi.yaml`.
