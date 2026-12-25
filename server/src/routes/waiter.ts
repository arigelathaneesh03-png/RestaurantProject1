import { Router } from 'express';
import { z } from 'zod';
import { getDb, runInTransaction } from '../db/connection.js';
import { AuthenticatedRequest, requireStaffAuth } from '../middleware/auth.js';
import { generateNumericOtp, sha256Hex } from '../services/crypto.js';
import {
  disconnectCustomerSessionSockets,
  emitRealtimeEvent,
  notifyAndEmit,
  scheduleDisconnectCustomerSessionSockets,
} from '../realtime/socket.js';

export const waiterRouter = Router();

waiterRouter.use(requireStaffAuth('WAITER', 'MANAGER'));

waiterRouter.get('/dashboard', (req: AuthenticatedRequest, res) => {
  const restaurantId = req.staffUser!.restaurantId;
  const db = getDb();

  const tables = db
    .prepare(
      `SELECT t.id, t.table_number, t.capacity, t.status, t.updated_at,
              (SELECT cs.id FROM customer_sessions cs
               WHERE cs.table_id = t.id AND cs.status IN ('PENDING_VERIFICATION', 'OTP_SENT', 'VERIFIED', 'BILL_REQUESTED')
               ORDER BY cs.id DESC LIMIT 1) AS active_session_id,
              (SELECT cs.status FROM customer_sessions cs
               WHERE cs.table_id = t.id AND cs.status IN ('PENDING_VERIFICATION', 'OTP_SENT', 'VERIFIED', 'BILL_REQUESTED')
               ORDER BY cs.id DESC LIMIT 1) AS active_session_status
       FROM tables t
       WHERE t.restaurant_id = ?
       ORDER BY t.id ASC`
    )
    .all(restaurantId) as Array<Record<string, unknown>>;

  const pendingVerifications = db
    .prepare(
      `SELECT cs.id AS session_id, cs.table_id, t.table_number, cs.guest_name, cs.status, cs.created_at,
              (SELECT ov.otp_preview_for_waiter FROM otp_verifications ov
               WHERE ov.session_id = cs.id AND ov.verified_at IS NULL
               ORDER BY ov.id DESC LIMIT 1) AS active_otp,
              (SELECT ov.expires_at FROM otp_verifications ov
               WHERE ov.session_id = cs.id AND ov.verified_at IS NULL
               ORDER BY ov.id DESC LIMIT 1) AS otp_expires_at
       FROM customer_sessions cs
       JOIN tables t ON t.id = cs.table_id
       WHERE cs.restaurant_id = ? AND cs.status IN ('PENDING_VERIFICATION', 'OTP_SENT')
       ORDER BY cs.id DESC`
    )
    .all(restaurantId) as Array<Record<string, unknown>>;

  const orders = db
    .prepare(
      `SELECT o.id, o.session_id, o.table_id, t.table_number, o.status, o.priority,
              o.total_cents, o.created_at, o.updated_at
       FROM orders o
       JOIN tables t ON t.id = o.table_id
       WHERE o.restaurant_id = ?
         AND date(o.created_at) = date('now')
       ORDER BY o.id DESC
       LIMIT 60`
    )
    .all(restaurantId) as Array<Record<string, unknown>>;

  const getOrderItems = db.prepare(
    `SELECT oi.id, oi.item_name_snapshot, oi.quantity, oi.line_total_cents,
            (SELECT pi.instruction FROM preparation_instructions pi WHERE pi.order_item_id = oi.id LIMIT 1) AS instruction
     FROM order_items oi WHERE oi.order_id = ?`
  );
  const getOrderNotes = db.prepare(
    `SELECT instruction FROM preparation_instructions WHERE order_id = ? AND order_item_id IS NULL`
  );
  const enrichedOrders: Array<Record<string, unknown> & { items: unknown[]; orderNotes: string[] }> =
    orders.map((o) => ({
      ...o,
      items: getOrderItems.all(Number(o.id)),
      orderNotes: (getOrderNotes.all(Number(o.id)) as Array<{ instruction: string }>).map(
        (n) => n.instruction
      ),
    }));

  const rawBills = db
    .prepare(
      `SELECT b.id, b.session_id, b.table_id, t.table_number, b.subtotal_cents, b.discount_cents,
              b.tax_cents, b.tip_cents, b.total_cents, b.status, b.updated_at,
              cs.status AS session_status, cs.guest_name,
              (SELECT p.method FROM payments p WHERE p.bill_id = b.id ORDER BY p.id DESC LIMIT 1) AS latest_payment_method,
              (SELECT p.status FROM payments p WHERE p.bill_id = b.id ORDER BY p.id DESC LIMIT 1) AS latest_payment_status
       FROM bills b
       JOIN tables t ON t.id = b.table_id
       JOIN customer_sessions cs ON cs.id = b.session_id
       WHERE b.restaurant_id = ? AND (b.status IN ('OPEN', 'PENDING_PAYMENT') OR date(b.updated_at) = date('now'))
       ORDER BY b.updated_at DESC
       LIMIT 40`
    )
    .all(restaurantId) as Array<Record<string, unknown>>;

  const getBillItems = db.prepare(
    `SELECT oi.id, oi.order_id, oi.item_name_snapshot, oi.unit_price_cents, oi.quantity, oi.line_total_cents
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     WHERE o.session_id = ? AND o.status != 'CANCELLED'
     ORDER BY oi.id ASC`
  );
  const bills = rawBills.map((b) => ({
    ...b,
    items: getBillItems.all(Number(b.session_id)),
  }));

  const reservations = db
    .prepare(
      `SELECT r.id, r.table_id, t.table_number, r.guest_name, r.guest_phone, r.party_size, r.reserved_for, r.status, r.created_at
       FROM reservations r
       JOIN tables t ON t.id = r.table_id
       WHERE r.restaurant_id = ?
       ORDER BY r.reserved_for ASC, r.id DESC
       LIMIT 40`
    )
    .all(restaurantId);

  const servedTodayRow = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM orders
       WHERE restaurant_id = ? AND status = 'SERVED' AND date(updated_at) = date('now')`
    )
    .get(restaurantId) as { count: number };

  const activeTablesCount = tables.filter((t) => t.status === 'OCCUPIED').length;
  const readyOrders = enrichedOrders.filter((o) => o.status === 'READY');

  const notifications = db
    .prepare(
      `SELECT id, type, title, message, payload_json, is_read, created_at
       FROM notifications
       WHERE restaurant_id = ? AND target_role = 'WAITER'
       ORDER BY id DESC LIMIT 30`
    )
    .all(restaurantId);

  res.json({
    stats: {
      activeTables: activeTablesCount,
      pendingRequests: pendingVerifications.length,
      ordersServedToday: servedTodayRow.count,
      foodReadyCount: readyOrders.length,
    },
    tables,
    pendingVerifications,
    recentOrders: enrichedOrders,
    readyOrders,
    bills,
    reservations,
    notifications,
  });
});

const verifyCustomerSchema = z.object({
  action: z.enum(['ACCEPT', 'REJECT']),
});

waiterRouter.post('/sessions/:sessionId/verify', (req: AuthenticatedRequest, res) => {
  const sessionId = Number(req.params.sessionId);
  if (!Number.isInteger(sessionId) || sessionId <= 0) {
    res.status(400).json({ error: 'Invalid session ID' });
    return;
  }

  const parsed = verifyCustomerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Action must be ACCEPT or REJECT' });
    return;
  }

  const staff = req.staffUser!;
  const db = getDb();

  const outcome = runInTransaction((tx) => {
    const sess = tx
      .prepare(
        `SELECT cs.id, cs.table_id, cs.status, t.table_number
         FROM customer_sessions cs
         JOIN tables t ON t.id = cs.table_id
         WHERE cs.id = ? AND cs.restaurant_id = ?`
      )
      .get(sessionId, staff.restaurantId) as
      | { id: number; table_id: number; status: string; table_number: string }
      | undefined;

    if (!sess) {
      return { ok: false as const, code: 404, error: 'Customer session not found' };
    }

    if (!['PENDING_VERIFICATION', 'OTP_SENT'].includes(sess.status)) {
      return {
        ok: false as const,
        code: 409,
        error: `Cannot verify or issue OTP for session in ${sess.status} state.`,
      };
    }

    if (parsed.data.action === 'REJECT') {
      tx.prepare(
        `UPDATE customer_sessions
         SET status = 'REJECTED',
             session_token_hash = NULL,
             verified_by_waiter_id = ?,
             closed_at = datetime('now')
         WHERE id = ?`
      ).run(staff.userId, sessionId);

      tx.prepare(
        `UPDATE otp_verifications SET attempts = max_attempts
         WHERE session_id = ? AND verified_at IS NULL`
      ).run(sessionId);

      return {
        ok: true as const,
        action: 'REJECT' as const,
        tableId: sess.table_id,
        tableNumber: sess.table_number,
      };
    }

    const otp = generateNumericOtp(6);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

    // Invalidate any previous unverified OTPs for this session by marking attempts maxed
    tx.prepare(
      `UPDATE otp_verifications SET attempts = max_attempts
       WHERE session_id = ? AND verified_at IS NULL`
    ).run(sessionId);

    tx.prepare(
      `INSERT INTO otp_verifications (session_id, restaurant_id, otp_hash, otp_preview_for_waiter, expires_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(sessionId, staff.restaurantId, sha256Hex(otp), otp, expiresAt);

    tx.prepare(
      `UPDATE customer_sessions
       SET status = 'OTP_SENT', verified_by_waiter_id = ?
       WHERE id = ?`
    ).run(staff.userId, sessionId);

    return {
      ok: true as const,
      action: 'ACCEPT' as const,
      otp,
      expiresAt,
      tableId: sess.table_id,
      tableNumber: sess.table_number,
    };
  }, db);

  if (!outcome.ok) {
    res.status(outcome.code).json({ error: outcome.error });
    return;
  }

  if (outcome.action === 'REJECT') {
    notifyAndEmit(
      {
        restaurantId: staff.restaurantId,
        targetRole: 'CUSTOMER',
        targetSessionId: sessionId,
        type: 'VERIFICATION_REJECTED',
        title: 'Verification Declined',
        message: 'Waiter could not confirm presence at the table. Please speak with floor staff.',
        payload: { sessionId, status: 'REJECTED' },
      },
      'session:rejected',
      db
    );
    emitRealtimeEvent(staff.restaurantId, { roles: ['WAITER', 'MANAGER'] }, 'waiter:queue_updated', {
      sessionId,
    });
    scheduleDisconnectCustomerSessionSockets(sessionId, 'session_rejected', 100);
    res.json({ ok: true, status: 'REJECTED' });
    return;
  }

  notifyAndEmit(
    {
      restaurantId: staff.restaurantId,
      targetRole: 'CUSTOMER',
      targetSessionId: sessionId,
      type: 'OTP_ISSUED',
      title: `Waiter Verified Table ${outcome.tableNumber}`,
      message: 'Your waiter has verified your table and generated an OTP. Enter the 6-digit OTP shared by your waiter.',
      payload: { sessionId, status: 'OTP_SENT', expiresAt: outcome.expiresAt },
    },
    'session:otp_issued',
    db
  );

  emitRealtimeEvent(staff.restaurantId, { roles: ['WAITER', 'MANAGER'] }, 'waiter:queue_updated', {
    sessionId,
    status: 'OTP_SENT',
  });

  res.json({
    ok: true,
    status: 'OTP_SENT',
    otp: outcome.otp,
    expiresAt: outcome.expiresAt,
    tableNumber: outcome.tableNumber,
  });
});

const tableStatusSchema = z.object({
  status: z.enum(['AVAILABLE', 'OCCUPIED', 'RESERVED']),
});

waiterRouter.patch('/tables/:tableId/status', (req: AuthenticatedRequest, res) => {
  const tableId = Number(req.params.tableId);
  if (!Number.isInteger(tableId) || tableId <= 0) {
    res.status(400).json({ error: 'Invalid table ID' });
    return;
  }

  const parsed = tableStatusSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid table status' });
    return;
  }

  const staff = req.staffUser!;
  const db = getDb();

  const outcome = runInTransaction((tx) => {
    const updated = tx
      .prepare(
        `UPDATE tables SET status = ?, updated_at = datetime('now')
         WHERE id = ? AND restaurant_id = ?`
      )
      .run(parsed.data.status, tableId, staff.restaurantId);

    if (updated.changes === 0) {
      return { found: false as const, closedSessionIds: [] as number[] };
    }

    let closedSessionIds: number[] = [];
    if (parsed.data.status === 'AVAILABLE') {
      const openRows = tx
        .prepare(
          `SELECT id FROM customer_sessions
           WHERE table_id = ? AND restaurant_id = ?
             AND status IN ('PENDING_VERIFICATION', 'OTP_SENT', 'VERIFIED', 'BILL_REQUESTED')`
        )
        .all(tableId, staff.restaurantId) as Array<{ id: number }>;
      closedSessionIds = openRows.map((r) => r.id);

      if (closedSessionIds.length > 0) {
        tx.prepare(
          `UPDATE customer_sessions
           SET status = 'CLOSED',
               session_token_hash = NULL,
               closed_at = datetime('now')
           WHERE table_id = ? AND restaurant_id = ?
             AND status IN ('PENDING_VERIFICATION', 'OTP_SENT', 'VERIFIED', 'BILL_REQUESTED')`
        ).run(tableId, staff.restaurantId);

        const lockOtp = tx.prepare(
          `UPDATE otp_verifications SET attempts = max_attempts
           WHERE session_id = ? AND verified_at IS NULL`
        );
        for (const sid of closedSessionIds) {
          lockOtp.run(sid);
        }
      }
    }

    return { found: true as const, closedSessionIds };
  }, db);

  if (!outcome.found) {
    res.status(404).json({ error: 'Table not found' });
    return;
  }

  for (const sid of outcome.closedSessionIds) {
    disconnectCustomerSessionSockets(sid, 'table_reset');
  }

  emitRealtimeEvent(
    staff.restaurantId,
    { roles: ['WAITER', 'MANAGER'] },
    'table:updated',
    { tableId, status: parsed.data.status }
  );

  res.json({ ok: true, tableId, status: parsed.data.status });
});

waiterRouter.post('/orders/:orderId/serve', (req: AuthenticatedRequest, res) => {
  const orderId = Number(req.params.orderId);
  if (!Number.isInteger(orderId) || orderId <= 0) {
    res.status(400).json({ error: 'Invalid order ID' });
    return;
  }

  const staff = req.staffUser!;
  const db = getDb();

  const outcome = runInTransaction((tx) => {
    const order = tx
      .prepare(
        `SELECT o.id, o.session_id, o.table_id, o.status, t.table_number
         FROM orders o
         JOIN tables t ON t.id = o.table_id
         WHERE o.id = ? AND o.restaurant_id = ?`
      )
      .get(orderId, staff.restaurantId) as
      | { id: number; session_id: number; table_id: number; status: string; table_number: string }
      | undefined;

    if (!order) {
      return { ok: false as const, code: 404, error: 'Order not found' };
    }
    if (order.status === 'SERVED') {
      return { ok: false as const, code: 409, error: `Order #${orderId} is already marked SERVED.` };
    }
    if (order.status !== 'READY') {
      return {
        ok: false as const,
        code: 409,
        error: `Order #${orderId} is currently ${order.status} and must be READY before serving.`,
      };
    }

    tx.prepare(
      `UPDATE orders
       SET status = 'SERVED', served_by_waiter_id = ?, updated_at = datetime('now')
       WHERE id = ? AND status = 'READY'`
    ).run(staff.userId, orderId);

    tx.prepare(
      `INSERT INTO order_status_history (order_id, from_status, to_status, changed_by_user_id, note)
       VALUES (?, 'READY', 'SERVED', ?, ?)`
    ).run(orderId, staff.userId, `Served by ${staff.fullName}`);

    return {
      ok: true as const,
      sessionId: order.session_id,
      tableNumber: order.table_number,
    };
  }, db);

  if (!outcome.ok) {
    res.status(outcome.code).json({ error: outcome.error });
    return;
  }

  notifyAndEmit(
    {
      restaurantId: staff.restaurantId,
      targetRole: 'CUSTOMER',
      targetSessionId: outcome.sessionId,
      type: 'ORDER_SERVED',
      title: 'Enjoy Your Meal!',
      message: `Order #${orderId} has been served to Table ${outcome.tableNumber}. You can add more items or request the bill anytime.`,
      payload: { orderId, status: 'SERVED' },
    },
    'order:updated',
    db
  );

  emitRealtimeEvent(
    staff.restaurantId,
    { roles: ['WAITER', 'CHEF', 'MANAGER'] },
    'order:updated',
    { orderId, status: 'SERVED', tableNumber: outcome.tableNumber }
  );

  res.json({ ok: true, orderId, status: 'SERVED' });
});

waiterRouter.post('/notifications/read', (req: AuthenticatedRequest, res) => {
  const db = getDb();
  db.prepare(
    "UPDATE notifications SET is_read = 1 WHERE restaurant_id = ? AND target_role = 'WAITER' AND is_read = 0"
  ).run(req.staffUser!.restaurantId);
  res.json({ ok: true });
});

const createReservationSchema = z.object({
  tableId: z.number().int().positive(),
  guestName: z.string().trim().min(2).max(100),
  guestPhone: z.string().trim().min(5).max(30),
  partySize: z.number().int().min(1).max(24),
  reservedFor: z.string().min(8),
});

waiterRouter.post('/reservations', (req: AuthenticatedRequest, res) => {
  const parsed = createReservationSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid reservation details' });
    return;
  }

  const staff = req.staffUser!;
  const db = getDb();

  const table = db
    .prepare('SELECT id FROM tables WHERE id = ? AND restaurant_id = ?')
    .get(parsed.data.tableId, staff.restaurantId);
  if (!table) {
    res.status(404).json({ error: 'Table not found' });
    return;
  }

  const reservationId = runInTransaction((tx) => {
    const ins = tx
      .prepare(
        `INSERT INTO reservations (restaurant_id, table_id, guest_name, guest_phone, party_size, reserved_for, status)
         VALUES (?, ?, ?, ?, ?, ?, 'CONFIRMED')`
      )
      .run(
        staff.restaurantId,
        parsed.data.tableId,
        parsed.data.guestName,
        parsed.data.guestPhone,
        parsed.data.partySize,
        parsed.data.reservedFor
      );

    tx.prepare(
      "UPDATE tables SET status = 'RESERVED', updated_at = datetime('now') WHERE id = ? AND status = 'AVAILABLE'"
    ).run(parsed.data.tableId);

    return Number(ins.lastInsertRowid);
  }, db);

  emitRealtimeEvent(staff.restaurantId, { roles: ['WAITER', 'MANAGER'] }, 'table:updated', {
    tableId: parsed.data.tableId,
  });

  res.status(201).json({ id: reservationId });
});

const updateReservationSchema = z.object({
  status: z.enum(['CONFIRMED', 'SEATED', 'CANCELLED', 'COMPLETED']),
});

waiterRouter.patch('/reservations/:reservationId', (req: AuthenticatedRequest, res) => {
  const reservationId = Number(req.params.reservationId);
  const parsed = updateReservationSchema.safeParse(req.body);
  if (!Number.isInteger(reservationId) || reservationId <= 0 || !parsed.success) {
    res.status(400).json({ error: 'Invalid reservation update request' });
    return;
  }

  const staff = req.staffUser!;
  const db = getDb();

  const result = runInTransaction((tx) => {
    const row = tx
      .prepare('SELECT id, table_id FROM reservations WHERE id = ? AND restaurant_id = ?')
      .get(reservationId, staff.restaurantId) as { id: number; table_id: number } | undefined;
    if (!row) return { found: false as const };

    tx.prepare('UPDATE reservations SET status = ? WHERE id = ?').run(parsed.data.status, reservationId);
    if (parsed.data.status === 'SEATED') {
      tx.prepare("UPDATE tables SET status = 'OCCUPIED', updated_at = datetime('now') WHERE id = ?").run(
        row.table_id
      );
    } else if (parsed.data.status === 'CANCELLED' || parsed.data.status === 'COMPLETED') {
      tx.prepare(
        "UPDATE tables SET status = 'AVAILABLE', updated_at = datetime('now') WHERE id = ? AND status = 'RESERVED'"
      ).run(row.table_id);
    }

    return { found: true as const, tableId: row.table_id };
  }, db);

  if (!result.found) {
    res.status(404).json({ error: 'Reservation not found' });
    return;
  }

  emitRealtimeEvent(staff.restaurantId, { roles: ['WAITER', 'MANAGER'] }, 'table:updated', {
    tableId: result.tableId,
  });

  res.json({ ok: true, status: parsed.data.status });
});

