import express, { Application, Request, Response, NextFunction } from 'express';
import dotenv from 'dotenv';

dotenv.config();

import authRoutes       from './routes/auth';
import seatRoutes       from './routes/seats';
import bookingRoutes    from './routes/bookings';
import usersRouter      from './routes/users';
import closuresRouter   from './routes/closures';
import walletRouter     from './routes/wallet';
import pricingRouter    from './routes/pricing-plans';
import maintenanceRouter from './routes/maintenance';
import noticesRouter    from './routes/notices';

const app: Application = express();
const PORT = process.env.PORT || 5000;

if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

// A blank allowlist defaults to the frontend in development and stays empty in production.
const configuredOrigins = (process.env.CORS_ORIGIN ?? '').split(',')
  .map((origin) => origin.trim().replace(/\/$/, ''))
  .filter(Boolean);
const allowedOrigins = new Set(configuredOrigins);
if (allowedOrigins.size === 0 && process.env.NODE_ENV !== 'production') {
  const frontendOrigin = process.env.FRONTEND_URL?.trim() || 'http://localhost:3000';
  allowedOrigins.add(frontendOrigin.replace(/\/$/, ''));
}

// --- CORS Middleware (Native) ---
app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.get('Origin');
  res.vary('Origin');
  if (origin && allowedOrigins.has(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  }
  if (req.method === 'OPTIONS') {
    res.sendStatus(200);
    return;
  }
  next();
});

// --- Middleware ---
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// --- Routes ---
app.use('/api/auth',          authRoutes);
app.use('/api/seats',         seatRoutes);
app.use('/api/bookings',      bookingRoutes);
app.use('/api/users',         usersRouter);
app.use('/api/closures',      closuresRouter);
app.use('/api/wallet',        walletRouter);
app.use('/api/pricing-plans', pricingRouter);
app.use('/api/maintenance',   maintenanceRouter);
app.use('/api/notices',       noticesRouter);

// --- Health Check ---
app.get('/api/health', (_req: Request, res: Response) => {
  res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
});

// --- 404 Handler ---
app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: 'Route not found.' });
});

// --- Global Error Handler ---
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err.stack);
  res.status(500).json({ error: 'Internal server error.' });
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});

export default app;
