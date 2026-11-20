// backend/src/scripts/seed.ts
// Idempotent seed: admin user, seats C1-C20, pricing plans with start/end times.
// Run with: npm run db:seed

import dotenv from 'dotenv';
dotenv.config();

import mysql from 'mysql2/promise';
import bcrypt from 'bcrypt';

const BCRYPT_ROUNDS = 12;

async function run() {
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'library_management',
    multipleStatements: true,
  });

  // 1. Seed admin user
  const adminEmail = 'admin@library.com';
  const [existingAdmin] = await connection.query<any[]>(
    'SELECT id FROM users WHERE email = ? LIMIT 1',
    [adminEmail]
  );

  if (existingAdmin.length === 0) {
    const passwordHash = await bcrypt.hash('Admin@123', BCRYPT_ROUNDS);
    await connection.query(
      `INSERT INTO users (name, email, password_hash, role, status)
       VALUES (?, ?, ?, 'admin', 'active')`,
      ['Admin', adminEmail, passwordHash]
    );
    console.log('✅ Default admin user created (admin@library.com / Admin@123).');
  } else {
    console.log('ℹ️  Admin user already exists, skipping.');
  }

  // 2. Seed seats C1-C20
  const seatValues: string[] = [];
  const seatParams: string[] = [];
  for (let i = 1; i <= 20; i++) {
    seatValues.push('(?, TRUE)');
    seatParams.push(`C${i}`);
  }
  await connection.query(
    `INSERT IGNORE INTO seats (seat_identifier, is_operational) VALUES ${seatValues.join(', ')}`,
    seatParams
  );
  console.log('✅ Seats C1-C20 seeded.');

  // 3. Seed pricing plans with start_time and end_time
  const plans = [
    { name: 'Daily — Full Day',       duration_type: 'daily',   shift_type: 'full',        price: 180.00,  start_time: '06:00 AM', end_time: '10:00 PM' },
    { name: 'Weekly — Full Day',      duration_type: 'weekly',  shift_type: 'full',        price: 1050.00, start_time: '06:00 AM', end_time: '10:00 PM' },
    { name: 'Weekly — First Half',    duration_type: 'weekly',  shift_type: 'first_half',  price: 500.00,  start_time: '06:00 AM', end_time: '02:00 PM' },
    { name: 'Weekly — Second Half',   duration_type: 'weekly',  shift_type: 'second_half', price: 500.00,  start_time: '02:00 PM', end_time: '10:00 PM' },
    { name: 'Monthly — Full Day',     duration_type: 'monthly', shift_type: 'full',        price: 3500.00, start_time: '06:00 AM', end_time: '10:00 PM' },
    { name: 'Monthly — First Half',   duration_type: 'monthly', shift_type: 'first_half',  price: 1800.00, start_time: '06:00 AM', end_time: '02:00 PM' },
    { name: 'Monthly — Second Half',  duration_type: 'monthly', shift_type: 'second_half', price: 1800.00, start_time: '02:00 PM', end_time: '10:00 PM' },
  ];

  for (const p of plans) {
    await connection.query(
      `INSERT INTO pricing_plans (name, duration_type, shift_type, price, start_time, end_time)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         name = VALUES(name),
         price = VALUES(price),
         start_time = VALUES(start_time),
         end_time = VALUES(end_time)`,
      [p.name, p.duration_type, p.shift_type, p.price, p.start_time, p.end_time]
    );
  }
  console.log('✅ Pricing plans seeded with start_time/end_time.');

  console.log('✅ Seed complete.');
  await connection.end();
}

run().catch(err => {
  console.error('❌ Seed failed:', err);
  process.exit(1);
});
