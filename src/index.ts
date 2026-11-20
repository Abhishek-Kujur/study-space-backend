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

// --- CORS Middleware (Native) ---
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  if (_req.method === 'OPTIONS') {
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
  res.status(200).json({ status: 'ok', message: 'Library Management API is running.' });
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
