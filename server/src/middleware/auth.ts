import { Request, Response, NextFunction } from 'express';
import { getDb } from '../db/connection.js';
import {
  StaffRole,
  StaffTokenPayload,
  CustomerSessionTokenPayload,
  verifyStaffJwt,
  verifyCustomerSessionJwt,
  sha256Hex,
} from '../services/crypto.js';

export interface AuthenticatedRequest extends Request {
  staffUser?: StaffTokenPayload;
  customerSession?: CustomerSessionTokenPayload & { status: string };
}

function extractBearerOrCookie(req: Request, cookieName: string, headerName = 'authorization'): string | null {
  const cookieVal = req.cookies?.[cookieName];
  if (typeof cookieVal === 'string' && cookieVal.length > 0) {
    return cookieVal;
  }
  const rawHeader = req.headers[headerName];
  if (typeof rawHeader === 'string' && rawHeader.startsWith('Bearer ')) {
    return rawHeader.slice(7).trim();
  }
  return null;
}

export function requireStaffAuth(...allowedRoles: StaffRole[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const token = extractBearerOrCookie(req, 'res_staff_token');
    if (!token) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    try {
      const payload = verifyStaffJwt(token);
      const db = getDb();
      const row = db
        .prepare(
          `SELECT u.id, u.is_active, u.restaurant_id, r.name AS role_name, s.status AS staff_status, s.full_name
           FROM users u
           JOIN roles r ON r.id = u.role_id
           LEFT JOIN staff s ON s.user_id = u.id
           WHERE u.id = ?`
        )
        .get(payload.userId) as
        | {
            id: number;
            is_active: number;
            restaurant_id: number;
            role_name: StaffRole;
            staff_status: string | null;
            full_name: string | null;
          }
        | undefined;

      if (!row || row.is_active !== 1 || row.staff_status === 'INACTIVE') {
        res.status(401).json({ error: 'Account inactive or not found' });
        return;
      }

      if (allowedRoles.length > 0 && !allowedRoles.includes(row.role_name)) {
        res.status(403).json({ error: 'Forbidden: insufficient role permissions' });
        return;
      }

      req.staffUser = {
        userId: row.id,
        restaurantId: row.restaurant_id,
        role: row.role_name,
        email: payload.email,
        fullName: row.full_name ?? payload.fullName,
      };
      next();
    } catch {
      res.status(401).json({ error: 'Invalid or expired staff session' });
    }
  };
}

export function requireCustomerSession(options: { allowPending?: boolean; allowClosed?: boolean } = {}) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const customHeader = req.headers['x-customer-session'];
    const token =
      (typeof customHeader === 'string' && customHeader.trim()) ||
      extractBearerOrCookie(req, 'res_customer_token', 'x-customer-authorization');

    if (!token) {
      res.status(401).json({ error: 'Customer table session token required. Please scan your table QR code.' });
      return;
    }

    try {
      const payload = verifyCustomerSessionJwt(token);
      const db = getDb();
      const session = db
        .prepare(
          `SELECT id, restaurant_id, table_id, status, session_token_hash
           FROM customer_sessions
           WHERE id = ?`
        )
        .get(payload.sessionId) as
        | {
            id: number;
            restaurant_id: number;
            table_id: number;
            status: string;
            session_token_hash: string | null;
          }
        | undefined;

      if (!session || session.restaurant_id !== payload.restaurantId || session.table_id !== payload.tableId) {
        res.status(401).json({ error: 'Invalid table session' });
        return;
      }

      if (!session.session_token_hash || session.session_token_hash !== sha256Hex(token)) {
        res.status(401).json({ error: 'Session token revoked or superseded' });
        return;
      }

      if (!options.allowClosed && session.status === 'CLOSED') {
        res.status(403).json({ error: 'Table session is already closed' });
        return;
      }

      if (session.status === 'REJECTED') {
        res.status(403).json({ error: 'Table verification request was rejected by staff' });
        return;
      }

      if (!options.allowPending && payload.phase === 'PENDING') {
        res.status(403).json({ error: 'OTP verification required before accessing ordering' });
        return;
      }

      if (!options.allowPending && !['VERIFIED', 'BILL_REQUESTED', ...(options.allowClosed ? ['CLOSED'] : [])].includes(session.status)) {
        res.status(403).json({ error: 'OTP verification required before accessing ordering' });
        return;
      }

      req.customerSession = {
        ...payload,
        status: session.status,
      };
      next();
    } catch {
      res.status(401).json({ error: 'Invalid or expired customer session token' });
    }
  };
}

export function requireCustomerOrStaffAuth(options: {
  customerOptions?: { allowPending?: boolean; allowClosed?: boolean };
  staffRoles?: StaffRole[];
} = {}) {
  const customerAuth = requireCustomerSession(options.customerOptions);
  const staffAuth = requireStaffAuth(...(options.staffRoles ?? []));

  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const hasCustomerHeader =
      (typeof req.headers['x-customer-session'] === 'string' &&
        req.headers['x-customer-session'].trim().length > 0) ||
      (typeof req.headers['x-customer-authorization'] === 'string' &&
        req.headers['x-customer-authorization'].trim().length > 0);
    if (hasCustomerHeader) {
      customerAuth(req, res, next);
      return;
    }

    const hasStaffBearer =
      typeof req.headers.authorization === 'string' &&
      req.headers.authorization.startsWith('Bearer ') &&
      req.headers.authorization.slice(7).trim().length > 0;
    if (hasStaffBearer) {
      staffAuth(req, res, next);
      return;
    }

    const hasCustomerCookie =
      typeof req.cookies?.res_customer_token === 'string' &&
      req.cookies.res_customer_token.length > 0;
    if (hasCustomerCookie) {
      customerAuth(req, res, next);
      return;
    }

    const hasStaffCookie =
      typeof req.cookies?.res_staff_token === 'string' &&
      req.cookies.res_staff_token.length > 0;
    if (hasStaffCookie) {
      staffAuth(req, res, next);
      return;
    }

    res.status(401).json({ error: 'Authentication required' });
  };
}
