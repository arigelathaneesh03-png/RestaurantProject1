import { Server as HttpServer } from 'node:http';
import { Server as SocketIOServer, Socket } from 'socket.io';
import { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/connection.js';
import { AllRole, verifyStaffJwt, verifyCustomerSessionJwt } from '../services/crypto.js';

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

export function initSocketServer(httpServer: HttpServer, clientOrigin: string): SocketIOServer {
  io = new SocketIOServer(httpServer, {
    cors: {
      origin: clientOrigin,
      credentials: true,
    },
  });

  io.on('connection', (socket: Socket) => {
    const cookies = parseCookies(socket.handshake.headers.cookie);
    const staffToken =
      (typeof socket.handshake.auth?.staffToken === 'string' && socket.handshake.auth.staffToken) ||
      cookies.res_staff_token;
    const customerToken =
      (typeof socket.handshake.auth?.customerToken === 'string' && socket.handshake.auth.customerToken) ||
      cookies.res_customer_token;

    if (staffToken) {
      try {
        const staff = verifyStaffJwt(staffToken);
        socket.join(`restaurant:${staff.restaurantId}:${staff.role}`);
        socket.join(`restaurant:${staff.restaurantId}:staff`);
        socket.data.staff = staff;
      } catch {
        // invalid staff token ignored
      }
    }

    if (customerToken) {
      try {
        const customer = verifyCustomerSessionJwt(customerToken);
        socket.join(`session:${customer.sessionId}`);
        socket.join(`restaurant:${customer.restaurantId}:table:${customer.tableId}`);
        socket.data.customer = customer;
      } catch {
        // invalid customer token ignored
      }
    }

    socket.on('join:customer-session', (token: string) => {
      if (typeof token !== 'string') return;
      try {
        const customer = verifyCustomerSessionJwt(token);
        socket.join(`session:${customer.sessionId}`);
        socket.join(`restaurant:${customer.restaurantId}:table:${customer.tableId}`);
        socket.data.customer = customer;
      } catch {
        // ignore invalid token
      }
    });
  });

  return io;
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
