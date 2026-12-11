import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/connection.js';
import { env, getExternalIntegrationsStatus } from '../config/env.js';
import { verifyPassword, signStaffJwt, StaffRole } from '../services/crypto.js';
import { AuthenticatedRequest, requireStaffAuth } from '../middleware/auth.js';

export const authRouter = Router();

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

authRouter.post('/login', (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Valid email and password are required' });
    return;
  }

  const db = getDb();
  const user = db
    .prepare(
      `SELECT u.id, u.restaurant_id, u.email, u.password_hash, u.is_active,
              r.name AS role_name, s.full_name, s.status AS staff_status,
              rest.name AS restaurant_name, rest.currency, rest.tax_rate
       FROM users u
       JOIN roles r ON r.id = u.role_id
       JOIN restaurants rest ON rest.id = u.restaurant_id
       LEFT JOIN staff s ON s.user_id = u.id
       WHERE lower(u.email) = lower(?)`
    )
    .get(parsed.data.email.trim()) as
    | {
        id: number;
        restaurant_id: number;
        email: string;
        password_hash: string;
        is_active: number;
        role_name: StaffRole;
        full_name: string | null;
        staff_status: string | null;
        restaurant_name: string;
        currency: string;
        tax_rate: number;
      }
    | undefined;

  if (!user || !verifyPassword(parsed.data.password, user.password_hash)) {
    res.status(401).json({ error: 'Invalid email or password' });
    return;
  }

  if (user.is_active !== 1 || user.staff_status === 'INACTIVE') {
    res.status(403).json({ error: 'Staff account is deactivated. Please contact your manager.' });
    return;
  }

  const tokenPayload = {
    userId: user.id,
    restaurantId: user.restaurant_id,
    role: user.role_name,
    email: user.email,
    fullName: user.full_name ?? user.email,
  };
  const token = signStaffJwt(tokenPayload);

  res.cookie('res_staff_token', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.nodeEnv === 'production',
    maxAge: 12 * 60 * 60 * 1000,
    path: '/',
  });

  res.json({
    token,
    user: {
      id: user.id,
      email: user.email,
      role: user.role_name,
      fullName: user.full_name ?? user.email,
      restaurantId: user.restaurant_id,
      restaurantName: user.restaurant_name,
      currency: user.currency,
      taxRate: user.tax_rate,
    },
  });
});

authRouter.post('/logout', (_req, res) => {
  res.clearCookie('res_staff_token', { path: '/' });
  res.json({ ok: true });
});

authRouter.get('/me', requireStaffAuth(), (req: AuthenticatedRequest, res) => {
  const db = getDb();
  const rest = db
    .prepare('SELECT id, name, address, phone, currency, tax_rate FROM restaurants WHERE id = ?')
    .get(req.staffUser!.restaurantId) as {
    id: number;
    name: string;
    address: string;
    phone: string;
    currency: string;
    tax_rate: number;
  };

  res.json({
    user: req.staffUser,
    restaurant: rest,
    integrations: getExternalIntegrationsStatus(),
  });
});
