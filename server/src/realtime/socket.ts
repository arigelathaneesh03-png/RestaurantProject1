import { Server as HttpServer } from 'node:http';
import { Server as SocketIOServer, Socket } from 'socket.io';
import { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import {
  AllRole,
  CustomerSessionTokenPayload,
  StaffRole,
  StaffTokenPayload,
  sha256Hex,
  verifyCustomerSessionJwt,
  verifyStaffJwt,
} from '../services/crypto.js';

let io: SocketIOServer | null = null;

function parseCookies(cookieHeader?: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    result[key] = val;
  }
  return result;
}

function authenticateStaffSocketToken(token: string): StaffTokenPayload | null {
  if (!token || typeof token !== 'string') return null;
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
      return null;
    }

    return {
      userId: row.id,
      restaurantId: row.restaurant_id,
      role: row.role_name,
      email: payload.email,
      fullName: row.full_name ?? payload.fullName,
    };
  } catch {
    return null;
  }
}

function authenticateCustomerSocketToken(
  token: string
): { payload: CustomerSessionTokenPayload; tokenHash: string } | null {
  if (!token || typeof token !== 'string') return null;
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

    if (!session) return null;
    if (session.restaurant_id !== payload.restaurantId || session.table_id !== payload.tableId) {
      return null;
    }
    const tokenHash = sha256Hex(token);
    if (!session.session_token_hash || session.session_token_hash !== tokenHash) {
      return null;
    }
    if (session.status === 'CLOSED' || session.status === 'REJECTED') {
      return null;
    }
    if (payload.phase === 'VERIFIED' && !['VERIFIED', 'BILL_REQUESTED'].includes(session.status)) {
      return null;
    }

    return { payload, tokenHash };
  } catch {
    return null;
  }
}

export function initSocketServer(httpServer: HttpServer, clientOrigin: string): SocketIOServer {
  io = new SocketIOServer(httpServer, {
    cors: {
      origin: clientOrigin,
      credentials: true,
    },
  });

  io.use((socket, next) => {
    const cookies = parseCookies(socket.handshake.headers.cookie);
    const staffToken =
      (typeof socket.handshake.auth?.staffToken === 'string' && socket.handshake.auth.staffToken.trim()) ||
      cookies.res_staff_token;
    const customerToken =
      (typeof socket.handshake.auth?.customerToken === 'string' && socket.handshake.auth.customerToken.trim()) ||
      cookies.res_customer_token;

    if (customerToken && !staffToken) {
      const verified = authenticateCustomerSocketToken(customerToken);
      if (!verified) {
        next(new Error('Invalid, expired, or revoked customer session'));
        return;
      }
      socket.data.customer = verified.payload;
      socket.data.customerTokenHash = verified.tokenHash;
      next();
      return;
    }

    if (staffToken) {
      const staff = authenticateStaffSocketToken(staffToken);
      if (!staff) {
        next(new Error('Invalid or expired staff session'));
        return;
      }
      socket.data.staff = staff;
      if (customerToken) {
        const verified = authenticateCustomerSocketToken(customerToken);
        if (verified) {
          socket.data.customer = verified.payload;
          socket.data.customerTokenHash = verified.tokenHash;
        }
      }
      next();
      return;
    }

    next(new Error('Socket authentication required'));
  });

  io.on('connection', (socket: Socket) => {
    const staff = socket.data.staff as StaffTokenPayload | undefined;
    if (staff) {
      socket.join(`restaurant:${staff.restaurantId}:${staff.role}`);
      socket.join(`restaurant:${staff.restaurantId}:staff`);
    }

    const customer = socket.data.customer as CustomerSessionTokenPayload | undefined;
    if (customer) {
      socket.join(`session:${customer.sessionId}`);
      socket.join(`restaurant:${customer.restaurantId}:table:${customer.tableId}`);
    }

    socket.on('join:customer-session', (token: string, ack?: (res: { ok: boolean; error?: string }) => void) => {
      const verified = authenticateCustomerSocketToken(token);
      if (!verified) {
        ack?.({ ok: false, error: 'Invalid, expired, or revoked customer session' });
        socket.emit('session:invalidated', { reason: 'revoked_or_expired' });
        if (!socket.data.staff) {
          socket.disconnect(true);
        }
        return;
      }

      const existingCustomer = socket.data.customer as CustomerSessionTokenPayload | undefined;
      if (existingCustomer && existingCustomer.sessionId !== verified.payload.sessionId) {
        ack?.({ ok: false, error: 'Forbidden: cannot subscribe to another table session' });
        return;
      }

      socket.join(`session:${verified.payload.sessionId}`);
      socket.join(`restaurant:${verified.payload.restaurantId}:table:${verified.payload.tableId}`);
      socket.data.customer = verified.payload;
      socket.data.customerTokenHash = verified.tokenHash;
      ack?.({ ok: true });
    });
  });

  return io;
}

export function disconnectCustomerSessionSockets(
  sessionId: number,
  reason = 'session_revoked',
  keepTokenHash?: string
): void {
  if (!io) return;
  const room = io.sockets.adapter.rooms.get(`session:${sessionId}`);
  if (!room) return;
  for (const socketId of [...room]) {
    const sock = io.sockets.sockets.get(socketId);
    if (!sock) continue;
    if (keepTokenHash && sock.data.customerTokenHash === keepTokenHash) {
      continue;
    }
    sock.emit('session:invalidated', { sessionId, reason });
    sock.leave(`session:${sessionId}`);
    const cust = sock.data.customer as CustomerSessionTokenPayload | undefined;
    if (cust) {
      sock.leave(`restaurant:${cust.restaurantId}:table:${cust.tableId}`);
    }
    if (!sock.data.staff) {
      sock.disconnect(true);
    }
  }
}

export function scheduleDisconnectCustomerSessionSockets(
  sessionId: number,
  reason = 'session_closed',
  delayMs = 100
): void {
  const timer = setTimeout(() => {
    disconnectCustomerSessionSockets(sessionId, reason);
  }, delayMs);
  timer.unref();
}

export function getIO(): SocketIOServer | null {
  return io;
}

export interface NotificationInput {
  restaurantId: number;
  targetRole: AllRole;
  targetSessionId?: number | null;
  type: string;
  title: string;
  message: string;
  payload?: Record<string, unknown>;
}

export function persistNotification(db: DatabaseSync, input: NotificationInput): number {
  const res = db
    .prepare(
      `INSERT INTO notifications
       (restaurant_id, target_role, target_session_id, type, title, message, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.restaurantId,
      input.targetRole,
      input.targetSessionId ?? null,
      input.type,
      input.title,
      input.message,
      JSON.stringify(input.payload ?? {})
    );
  return Number(res.lastInsertRowid);
}

export function emitRealtimeEvent(
  restaurantId: number,
  targets: { roles?: Array<'CHEF' | 'WAITER' | 'MANAGER'>; sessionId?: number | null },
  eventName: string,
  payload: Record<string, unknown>
): void {
  if (!io) return;
  if (targets.roles) {
    for (const role of targets.roles) {
      io.to(`restaurant:${restaurantId}:${role}`).emit(eventName, payload);
    }
  }
  if (targets.sessionId) {
    io.to(`session:${targets.sessionId}`).emit(eventName, payload);
  }
}

export function notifyAndEmit(
  input: NotificationInput,
  eventName = 'notification:new',
  db: DatabaseSync = getDb()
): number {
  const id = persistNotification(db, input);
  const fullPayload = {
    id,
    restaurantId: input.restaurantId,
    targetRole: input.targetRole,
    targetSessionId: input.targetSessionId ?? null,
    type: input.type,
    title: input.title,
    message: input.message,
    payload: input.payload ?? {},
    createdAt: new Date().toISOString(),
  };

  if (input.targetRole === 'CUSTOMER' && input.targetSessionId) {
    emitRealtimeEvent(input.restaurantId, { sessionId: input.targetSessionId }, eventName, fullPayload);
  } else if (input.targetRole !== 'CUSTOMER') {
    emitRealtimeEvent(input.restaurantId, { roles: [input.targetRole] }, eventName, fullPayload);
  }
  return id;
}
