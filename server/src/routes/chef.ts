import { Router } from 'express';
import { z } from 'zod';
import { getDb, runInTransaction } from '../db/connection.js';
import { AuthenticatedRequest, requireStaffAuth } from '../middleware/auth.js';
import { emitRealtimeEvent, notifyAndEmit } from '../realtime/socket.js';

export const chefRouter = Router();

chefRouter.use(requireStaffAuth('CHEF', 'MANAGER'));

const ALLOWED_CHEF_TRANSITIONS: Record<string, string[]> = {
  PLACED: ['ACCEPTED', 'PREPARING'],
  ACCEPTED: ['PREPARING'],
  PREPARING: ['READY'],
};

chefRouter.get('/orders', (req: AuthenticatedRequest, res) => {
  const restaurantId = req.staffUser!.restaurantId;
  const db = getDb();

  const statusFilter = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : undefined;
  const categoryId = req.query.categoryId ? Number(req.query.categoryId) : undefined;
  const priority = typeof req.query.priority === 'string' ? req.query.priority.toUpperCase() : undefined;

  const orders = db
    .prepare(
      `SELECT o.id, o.session_id, o.table_id, t.table_number, o.status, o.priority,
              o.subtotal_cents, o.total_cents, o.created_at, o.updated_at,
              s.full_name AS assigned_chef_name
       FROM orders o
       JOIN tables t ON t.id = o.table_id
       LEFT JOIN staff s ON s.user_id = o.assigned_chef_id
       WHERE o.restaurant_id = ?
         AND o.status IN ('PLACED', 'ACCEPTED', 'PREPARING', 'READY', 'SERVED')
       ORDER BY
         CASE o.priority WHEN 'RUSH' THEN 1 WHEN 'HIGH' THEN 2 ELSE 3 END ASC,
         o.id DESC
       LIMIT 100`
    )
    .all(restaurantId) as Array<Record<string, unknown>>;

  const getItems = db.prepare(
    `SELECT oi.id, oi.food_item_id, oi.item_name_snapshot, oi.quantity,
            fi.category_id, fc.name AS category_name, fi.diet_type, fi.prep_time_mins,
            (SELECT pi.instruction FROM preparation_instructions pi WHERE pi.order_item_id = oi.id LIMIT 1) AS instruction
     FROM order_items oi
     JOIN food_items fi ON fi.id = oi.food_item_id
     JOIN food_categories fc ON fc.id = fi.category_id
     WHERE oi.order_id = ?`
  );
  const getOrderNotes = db.prepare(
    `SELECT instruction FROM preparation_instructions WHERE order_id = ? AND order_item_id IS NULL`
  );

  let enriched: Array<
    Record<string, unknown> & { items: Array<Record<string, unknown>>; orderNotes: string[] }
  > = orders.map((o) => {
    const items = getItems.all(Number(o.id)) as Array<Record<string, unknown>>;
    const orderNotes = (getOrderNotes.all(Number(o.id)) as Array<{ instruction: string }>).map(
      (n) => n.instruction
    );
    return { ...o, items, orderNotes };
  });

  if (statusFilter && statusFilter !== 'ALL') {
    if (statusFilter === 'COMPLETED') {
      enriched = enriched.filter((o) => o.status === 'READY' || o.status === 'SERVED');
    } else if (statusFilter === 'ACTIVE') {
      enriched = enriched.filter((o) => ['PLACED', 'ACCEPTED', 'PREPARING'].includes(String(o.status)));
    } else {
      enriched = enriched.filter((o) => o.status === statusFilter);
    }
  }

  if (priority && ['NORMAL', 'HIGH', 'RUSH'].includes(priority)) {
    enriched = enriched.filter((o) => o.priority === priority);
  }

  if (categoryId && !Number.isNaN(categoryId)) {
    enriched = enriched.filter((o) => o.items.some((i) => Number(i.category_id) === categoryId));
  }

  const categories = db
    .prepare('SELECT id, name FROM food_categories WHERE restaurant_id = ? AND is_active = 1 ORDER BY sort_order ASC')
    .all(restaurantId);

  const notifications = db
    .prepare(
      `SELECT id, type, title, message, payload_json, is_read, created_at
       FROM notifications
       WHERE restaurant_id = ? AND target_role = 'CHEF'
       ORDER BY id DESC LIMIT 25`
    )
    .all(restaurantId);

  res.json({ orders: enriched, categories, notifications });
});

const updateStatusSchema = z.object({
  status: z.enum(['ACCEPTED', 'PREPARING', 'READY']),
});

chefRouter.post('/orders/:orderId/status', (req: AuthenticatedRequest, res) => {
  const orderId = Number(req.params.orderId);
  if (!Number.isInteger(orderId) || orderId <= 0) {
    res.status(400).json({ error: 'Invalid order ID' });
    return;
  }

  const parsed = updateStatusSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid target status' });
    return;
  }

  const staff = req.staffUser!;
  const targetStatus = parsed.data.status;
  const db = getDb();

  const outcome = runInTransaction((tx) => {
    const order = tx
      .prepare(
        `SELECT o.id, o.restaurant_id, o.session_id, o.table_id, o.status, t.table_number
         FROM orders o
         JOIN tables t ON t.id = o.table_id
         WHERE o.id = ? AND o.restaurant_id = ?`
      )
      .get(orderId, staff.restaurantId) as
      | {
          id: number;
          restaurant_id: number;
          session_id: number;
          table_id: number;
          status: string;
          table_number: string;
        }
      | undefined;

    if (!order) {
      return { ok: false as const, code: 404, error: 'Order not found' };
    }

    if (order.status === targetStatus) {
      return {
        ok: false as const,
        code: 409,
        error: `Duplicate update prevented: Order #${orderId} is already ${targetStatus}.`,
      };
    }

    const allowed = ALLOWED_CHEF_TRANSITIONS[order.status] ?? [];
    if (!allowed.includes(targetStatus)) {
      return {
        ok: false as const,
        code: 409,
        error: `Cannot transition Order #${orderId} from ${order.status} to ${targetStatus}.`,
      };
    }

    tx.prepare(
      `UPDATE orders
       SET status = ?, assigned_chef_id = ?, updated_at = datetime('now')
       WHERE id = ? AND status = ?`
    ).run(targetStatus, staff.userId, orderId, order.status);

    tx.prepare(
      `INSERT INTO order_status_history (order_id, from_status, to_status, changed_by_user_id, note)
       VALUES (?, ?, ?, ?, ?)`
    ).run(orderId, order.status, targetStatus, staff.userId, `Updated by ${staff.fullName}`);

    return {
      ok: true as const,
      orderId,
      previousStatus: order.status,
      newStatus: targetStatus,
      sessionId: order.session_id,
      tableId: order.table_id,
      tableNumber: order.table_number,
    };
  }, db);

  if (!outcome.ok) {
    res.status(outcome.code).json({ error: outcome.error });
    return;
  }

  // Real-time DB-backed notifications
  if (outcome.newStatus === 'PREPARING') {
    notifyAndEmit(
      {
        restaurantId: staff.restaurantId,
        targetRole: 'WAITER',
        targetSessionId: outcome.sessionId,
        type: 'ORDER_PREPARING',
        title: `Order #${orderId} Preparing (Table ${outcome.tableNumber})`,
        message: `${staff.fullName} started preparing Order #${orderId}.`,
        payload: { orderId, tableNumber: outcome.tableNumber, status: 'PREPARING' },
      },
      'order:updated',
      db
    );
    notifyAndEmit(
      {
        restaurantId: staff.restaurantId,
        targetRole: 'CUSTOMER',
        targetSessionId: outcome.sessionId,
        type: 'ORDER_PREPARING',
        title: 'Chef Started Preparing Your Order',
        message: `Order #${orderId} is now being prepared in the kitchen.`,
        payload: { orderId, status: 'PREPARING' },
      },
      'order:updated',
      db
    );
  } else if (outcome.newStatus === 'READY') {
    notifyAndEmit(
      {
        restaurantId: staff.restaurantId,
        targetRole: 'WAITER',
        targetSessionId: outcome.sessionId,
        type: 'FOOD_READY',
        title: `Food Ready — Table ${outcome.tableNumber}`,
        message: `Order #${orderId} for Table ${outcome.tableNumber} is ready for pickup and serving!`,
        payload: { orderId, tableNumber: outcome.tableNumber, status: 'READY' },
      },
      'order:ready',
      db
    );
    notifyAndEmit(
      {
        restaurantId: staff.restaurantId,
        targetRole: 'CUSTOMER',
        targetSessionId: outcome.sessionId,
        type: 'FOOD_READY',
        title: 'Your Food Is Ready!',
        message: `Order #${orderId} is plated and will be served to Table ${outcome.tableNumber} shortly.`,
        payload: { orderId, status: 'READY' },
      },
      'order:updated',
      db
    );
  } else {
    emitRealtimeEvent(
      staff.restaurantId,
      { roles: ['WAITER'], sessionId: outcome.sessionId },
      'order:updated',
      { orderId, status: outcome.newStatus, tableNumber: outcome.tableNumber }
    );
  }

  emitRealtimeEvent(
    staff.restaurantId,
    { roles: ['CHEF', 'MANAGER'] },
    'order:updated',
    { orderId, status: outcome.newStatus, tableNumber: outcome.tableNumber }
  );

  res.json({
    orderId,
    previousStatus: outcome.previousStatus,
    status: outcome.newStatus,
  });
});

chefRouter.post('/notifications/read', (req: AuthenticatedRequest, res) => {
  const db = getDb();
  db.prepare(
    "UPDATE notifications SET is_read = 1 WHERE restaurant_id = ? AND target_role = 'CHEF' AND is_read = 0"
  ).run(req.staffUser!.restaurantId);
  res.json({ ok: true });
});
