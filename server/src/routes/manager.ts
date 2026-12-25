import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import QRCode from 'qrcode';
import { z } from 'zod';
import { env, getExternalIntegrationsStatus } from '../config/env.js';
import { getDb, runInTransaction } from '../db/connection.js';
import { defaultCustomizationForCategory } from '../db/schema.js';
import { AuthenticatedRequest, requireStaffAuth } from '../middleware/auth.js';
import { buildQrString, hashPassword, signQrPayload } from '../services/crypto.js';
import { disconnectCustomerSessionSockets, emitRealtimeEvent } from '../realtime/socket.js';

export const managerRouter = Router();

managerRouter.use(requireStaffAuth('MANAGER'));

// Secure file upload configuration for dish images
const foodUploadDir = path.join(env.uploadsDir, 'menu');
fs.mkdirSync(foodUploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, foodUploadDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeExt = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext) ? ext : '.png';
    cb(null, `dish-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${safeExt}`);
  },
});

const uploadDishImage = multer({
  storage,
  limits: { fileSize: 3 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['image/png', 'image/jpeg', 'image/webp'];
    if (!allowed.includes(file.mimetype)) {
      cb(new Error('Only PNG, JPEG, and WebP images are allowed'));
      return;
    }
    cb(null, true);
  },
});

managerRouter.get('/overview', (req: AuthenticatedRequest, res) => {
  const restaurantId = req.staffUser!.restaurantId;
  const db = getDb();

  const kpis = db
    .prepare(
      `SELECT
         COALESCE((SELECT SUM(amount_cents) FROM payments WHERE restaurant_id = ? AND status = 'VERIFIED' AND date(verified_at) = date('now')), 0) AS today_revenue_cents,
         COALESCE((SELECT SUM(amount_cents) FROM payments WHERE restaurant_id = ? AND status = 'VERIFIED'), 0) AS total_revenue_cents,
         (SELECT COUNT(*) FROM orders WHERE restaurant_id = ? AND status != 'CANCELLED') AS total_orders,
         (SELECT COUNT(*) FROM orders WHERE restaurant_id = ? AND status IN ('PLACED', 'ACCEPTED', 'PREPARING', 'READY')) AS active_orders,
         (SELECT COUNT(*) FROM bills WHERE restaurant_id = ?) AS total_bills,
         COALESCE((SELECT ROUND(AVG(total_cents)) FROM orders WHERE restaurant_id = ? AND status != 'CANCELLED'), 0) AS avg_order_value_cents,
         COALESCE((SELECT SUM(amount_cents) FROM expenses WHERE restaurant_id = ?), 0) AS total_expenses_cents,
         COALESCE((SELECT SUM(amount_cents) FROM tips WHERE restaurant_id = ?), 0) AS total_tips_cents`
    )
    .get(
      restaurantId,
      restaurantId,
      restaurantId,
      restaurantId,
      restaurantId,
      restaurantId,
      restaurantId,
      restaurantId
    ) as Record<string, number>;

  const period = typeof req.query.period === 'string' ? req.query.period : 'daily';
  let chartSeries: Array<Record<string, unknown>> = [];

  if (period === 'monthly') {
    chartSeries = db
      .prepare(
        `SELECT strftime('%Y-%m', verified_at) AS label,
                COALESCE(SUM(amount_cents), 0) AS revenue_cents,
                COUNT(*) AS payment_count
         FROM payments
         WHERE restaurant_id = ? AND status = 'VERIFIED'
         GROUP BY strftime('%Y-%m', verified_at)
         ORDER BY label ASC
         LIMIT 12`
      )
      .all(restaurantId) as Array<Record<string, unknown>>;
  } else if (period === 'weekly') {
    chartSeries = db
      .prepare(
        `SELECT strftime('%Y-W%W', verified_at) AS label,
                COALESCE(SUM(amount_cents), 0) AS revenue_cents,
                COUNT(*) AS payment_count
         FROM payments
         WHERE restaurant_id = ? AND status = 'VERIFIED'
         GROUP BY strftime('%Y-W%W', verified_at)
         ORDER BY label ASC
         LIMIT 12`
      )
      .all(restaurantId) as Array<Record<string, unknown>>;
  } else {
    chartSeries = db
      .prepare(
        `SELECT date(verified_at) AS label,
                COALESCE(SUM(amount_cents), 0) AS revenue_cents,
                COUNT(*) AS payment_count
         FROM payments
         WHERE restaurant_id = ? AND status = 'VERIFIED'
         GROUP BY date(verified_at)
         ORDER BY label ASC
         LIMIT 14`
      )
      .all(restaurantId) as Array<Record<string, unknown>>;
  }

  const orderStatsByStatus = db
    .prepare(
      `SELECT status, COUNT(*) AS count
       FROM orders
       WHERE restaurant_id = ?
       GROUP BY status`
    )
    .all(restaurantId);

  const itemSales = db
    .prepare(
      `SELECT fi.id, fi.name, fi.diet_type, fi.price_cents, fi.avg_rating, fi.rating_count,
              fc.name AS category_name,
              COALESCE(SUM(CASE WHEN o.status != 'CANCELLED' THEN oi.quantity ELSE 0 END), 0) AS units_sold,
              COALESCE(SUM(CASE WHEN o.status != 'CANCELLED' THEN oi.line_total_cents ELSE 0 END), 0) AS revenue_cents
       FROM food_items fi
       JOIN food_categories fc ON fc.id = fi.category_id
       LEFT JOIN order_items oi ON oi.food_item_id = fi.id
       LEFT JOIN orders o ON o.id = oi.order_id
       WHERE fi.restaurant_id = ?
       GROUP BY fi.id
       ORDER BY units_sold DESC, revenue_cents DESC`
    )
    .all(restaurantId) as Array<Record<string, unknown>>;

  const bestSelling = itemSales.slice(0, 5);
  const leastSelling = [...itemSales].sort((a, b) => Number(a.units_sold) - Number(b.units_sold)).slice(0, 5);

  const popularCategories = db
    .prepare(
      `SELECT fc.id, fc.name,
              COALESCE(SUM(oi.quantity), 0) AS units_sold,
              COALESCE(SUM(oi.line_total_cents), 0) AS revenue_cents
       FROM food_categories fc
       LEFT JOIN food_items fi ON fi.category_id = fc.id
       LEFT JOIN order_items oi ON oi.food_item_id = fi.id
       LEFT JOIN orders o ON o.id = oi.order_id AND o.status != 'CANCELLED'
       WHERE fc.restaurant_id = ?
       GROUP BY fc.id
       ORDER BY units_sold DESC`
    )
    .all(restaurantId);

  const recentOrders = db
    .prepare(
      `SELECT o.id, t.table_number, o.status, o.priority, o.total_cents, o.created_at
       FROM orders o
       JOIN tables t ON t.id = o.table_id
       WHERE o.restaurant_id = ?
       ORDER BY o.id DESC
       LIMIT 10`
    )
    .all(restaurantId);

  const expenses = db
    .prepare(
      `SELECT id, category, description, amount_cents, incurred_on, created_at
       FROM expenses
       WHERE restaurant_id = ?
       ORDER BY incurred_on DESC, id DESC
       LIMIT 25`
    )
    .all(restaurantId);

  res.json({
    kpis: {
      ...kpis,
      net_profit_cents: kpis.total_revenue_cents - kpis.total_expenses_cents,
    },
    chartSeries,
    orderStatsByStatus,
    bestSelling,
    leastSelling,
    popularCategories,
    recentOrders,
    expenses,
    integrations: getExternalIntegrationsStatus(),
  });
});

// Expenses
const expenseSchema = z.object({
  category: z.string().trim().min(2).max(60),
  description: z.string().trim().min(2).max(200),
  amountCents: z.number().int().positive(),
  incurredOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

managerRouter.post('/expenses', (req: AuthenticatedRequest, res) => {
  const parsed = expenseSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid expense payload' });
    return;
  }

  const staff = req.staffUser!;
  const db = getDb();
  const ins = db
    .prepare(
      `INSERT INTO expenses (restaurant_id, category, description, amount_cents, incurred_on, created_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      staff.restaurantId,
      parsed.data.category,
      parsed.data.description,
      parsed.data.amountCents,
      parsed.data.incurredOn,
      staff.userId
    );

  res.status(201).json({ id: Number(ins.lastInsertRowid) });
});

// Staff Management
managerRouter.get('/staff', (req: AuthenticatedRequest, res) => {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT s.id AS staff_id, u.id AS user_id, u.email, u.is_active, r.name AS role,
              s.full_name, s.phone, s.shift, s.specialty, s.status, s.created_at
       FROM staff s
       JOIN users u ON u.id = s.user_id
       JOIN roles r ON r.id = u.role_id
       WHERE s.restaurant_id = ?
       ORDER BY s.id ASC`
    )
    .all(req.staffUser!.restaurantId);
  res.json({ staff: rows });
});

const createStaffSchema = z.object({
  fullName: z.string().trim().min(2).max(100),
  email: z.string().email(),
  password: z.string().min(8),
  role: z.enum(['CHEF', 'WAITER', 'MANAGER']),
  phone: z.string().trim().min(5).max(30),
  shift: z.string().trim().min(2).max(30).default('DAY'),
  specialty: z.string().trim().max(100).default(''),
});

managerRouter.post('/staff', (req: AuthenticatedRequest, res) => {
  const parsed = createStaffSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid staff details' });
    return;
  }

  const restaurantId = req.staffUser!.restaurantId;
  const db = getDb();

  const existing = db
    .prepare('SELECT id FROM users WHERE lower(email) = lower(?)')
    .get(parsed.data.email.trim());
  if (existing) {
    res.status(409).json({ error: 'A user with this email already exists.' });
    return;
  }

  const created = runInTransaction((tx) => {
    const roleRow = tx
      .prepare('SELECT id FROM roles WHERE name = ?')
      .get(parsed.data.role) as { id: number };
    const uRes = tx
      .prepare(
        `INSERT INTO users (restaurant_id, role_id, email, password_hash, is_active)
         VALUES (?, ?, ?, ?, 1)`
      )
      .run(restaurantId, roleRow.id, parsed.data.email.trim(), hashPassword(parsed.data.password));
    const userId = Number(uRes.lastInsertRowid);

    const sRes = tx
      .prepare(
        `INSERT INTO staff (user_id, restaurant_id, full_name, phone, shift, specialty, status)
         VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE')`
      )
      .run(
        userId,
        restaurantId,
        parsed.data.fullName,
        parsed.data.phone,
        parsed.data.shift,
        parsed.data.specialty
      );

    return { staffId: Number(sRes.lastInsertRowid), userId };
  }, db);

  res.status(201).json(created);
});

const updateStaffSchema = z.object({
  fullName: z.string().trim().min(2).max(100).optional(),
  phone: z.string().trim().min(5).max(30).optional(),
  shift: z.string().trim().min(2).max(30).optional(),
  specialty: z.string().trim().max(100).optional(),
  role: z.enum(['CHEF', 'WAITER', 'MANAGER']).optional(),
  isActive: z.boolean().optional(),
});

managerRouter.patch('/staff/:staffId', (req: AuthenticatedRequest, res) => {
  const staffId = Number(req.params.staffId);
  if (!Number.isInteger(staffId) || staffId <= 0) {
    res.status(400).json({ error: 'Invalid staff ID' });
    return;
  }

  const parsed = updateStaffSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid update payload' });
    return;
  }

  const restaurantId = req.staffUser!.restaurantId;
  const db = getDb();

  const row = db
    .prepare('SELECT id, user_id FROM staff WHERE id = ? AND restaurant_id = ?')
    .get(staffId, restaurantId) as { id: number; user_id: number } | undefined;

  if (!row) {
    res.status(404).json({ error: 'Staff member not found' });
    return;
  }

  if (row.user_id === req.staffUser!.userId && parsed.data.isActive === false) {
    res.status(400).json({ error: 'You cannot deactivate your own active manager account.' });
    return;
  }

  runInTransaction((tx) => {
    if (parsed.data.fullName !== undefined) {
      tx.prepare("UPDATE staff SET full_name = ?, updated_at = datetime('now') WHERE id = ?").run(
        parsed.data.fullName,
        staffId
      );
    }
    if (parsed.data.phone !== undefined) {
      tx.prepare("UPDATE staff SET phone = ?, updated_at = datetime('now') WHERE id = ?").run(
        parsed.data.phone,
        staffId
      );
    }
    if (parsed.data.shift !== undefined) {
      tx.prepare("UPDATE staff SET shift = ?, updated_at = datetime('now') WHERE id = ?").run(
        parsed.data.shift,
        staffId
      );
    }
    if (parsed.data.specialty !== undefined) {
      tx.prepare("UPDATE staff SET specialty = ?, updated_at = datetime('now') WHERE id = ?").run(
        parsed.data.specialty,
        staffId
      );
    }
    if (parsed.data.role !== undefined) {
      const roleRow = tx
        .prepare('SELECT id FROM roles WHERE name = ?')
        .get(parsed.data.role) as { id: number };
      tx.prepare("UPDATE users SET role_id = ?, updated_at = datetime('now') WHERE id = ?").run(
        roleRow.id,
        row.user_id
      );
    }
    if (parsed.data.isActive !== undefined) {
      const flag = parsed.data.isActive ? 1 : 0;
      const statusStr = parsed.data.isActive ? 'ACTIVE' : 'INACTIVE';
      tx.prepare("UPDATE users SET is_active = ?, updated_at = datetime('now') WHERE id = ?").run(
        flag,
        row.user_id
      );
      tx.prepare("UPDATE staff SET status = ?, updated_at = datetime('now') WHERE id = ?").run(
        statusStr,
        staffId
      );
    }
  }, db);

  res.json({ ok: true });
});

// Food Menu Management
managerRouter.get('/menu', (req: AuthenticatedRequest, res) => {
  const restaurantId = req.staffUser!.restaurantId;
  const db = getDb();

  const categories = db
    .prepare('SELECT id, name, sort_order, is_active FROM food_categories WHERE restaurant_id = ? ORDER BY sort_order ASC')
    .all(restaurantId);

  const items = db
    .prepare(
      `SELECT fi.*, fc.name AS category_name,
              COALESCE(fa.is_available, 1) AS is_available,
              COALESCE(fa.unavailable_reason, '') AS unavailable_reason
       FROM food_items fi
       JOIN food_categories fc ON fc.id = fi.category_id
       LEFT JOIN food_availability fa ON fa.food_item_id = fi.id
       WHERE fi.restaurant_id = ?
       ORDER BY fi.id DESC`
    )
    .all(restaurantId);

  res.json({ categories, items });
});

managerRouter.post(
  '/menu/upload-image',
  uploadDishImage.single('image'),
  (req: AuthenticatedRequest, res) => {
    if (!req.file) {
      res.status(400).json({ error: 'Image file is required' });
      return;
    }
    res.status(201).json({ imageUrl: `/uploads/menu/${req.file.filename}` });
  }
);

const customizationConfigSchema = z.object({
  spiceLevels: z.array(z.string().trim().min(1).max(30)).max(8),
  options: z.array(z.string().trim().min(1).max(40)).max(12),
});

const createFoodSchema = z.object({
  categoryId: z.number().int().positive(),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().min(3).max(500),
  priceCents: z.number().int().nonnegative(),
  dietType: z.enum(['VEG', 'NON_VEG']),
  imageUrl: z.string().trim().min(1).default('/uploads/seed/paneer-tikka.svg'),
  prepTimeMins: z.number().int().min(1).max(180).default(15),
  isCombo: z.boolean().default(false),
  isAvailable: z.boolean().default(true),
  unavailableReason: z.string().trim().max(200).default(''),
  customizationConfig: customizationConfigSchema.optional(),
});

managerRouter.post('/menu', (req: AuthenticatedRequest, res) => {
  const parsed = createFoodSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid dish data' });
    return;
  }

  const staff = req.staffUser!;
  const db = getDb();

  const cat = db
    .prepare('SELECT id, name FROM food_categories WHERE id = ? AND restaurant_id = ?')
    .get(parsed.data.categoryId, staff.restaurantId) as { id: number; name: string } | undefined;
  if (!cat) {
    res.status(404).json({ error: 'Food category not found' });
    return;
  }

  const customJson = JSON.stringify(
    parsed.data.customizationConfig ?? defaultCustomizationForCategory(cat.name)
  );

  const foodId = runInTransaction((tx) => {
    const fRes = tx
      .prepare(
        `INSERT INTO food_items
         (restaurant_id, category_id, name, description, price_cents, diet_type, image_url, prep_time_mins, is_combo, customization_config_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        staff.restaurantId,
        parsed.data.categoryId,
        parsed.data.name,
        parsed.data.description,
        parsed.data.priceCents,
        parsed.data.dietType,
        parsed.data.imageUrl,
        parsed.data.prepTimeMins,
        parsed.data.isCombo ? 1 : 0,
        customJson
      );
    const id = Number(fRes.lastInsertRowid);
    tx.prepare(
      `INSERT INTO food_availability (food_item_id, restaurant_id, is_available, unavailable_reason, updated_by_user_id)
       VALUES (?, ?, ?, ?, ?)`
    ).run(
      id,
      staff.restaurantId,
      parsed.data.isAvailable ? 1 : 0,
      parsed.data.unavailableReason,
      staff.userId
    );
    return id;
  }, db);

  emitRealtimeEvent(staff.restaurantId, { roles: ['MANAGER', 'WAITER', 'CHEF'] }, 'menu:updated', { foodId });
  res.status(201).json({ id: foodId });
});

const updateFoodSchema = z.object({
  categoryId: z.number().int().positive().optional(),
  name: z.string().trim().min(2).max(120).optional(),
  description: z.string().trim().min(3).max(500).optional(),
  priceCents: z.number().int().nonnegative().optional(),
  dietType: z.enum(['VEG', 'NON_VEG']).optional(),
  imageUrl: z.string().trim().min(1).optional(),
  isCombo: z.boolean().optional(),
  isAvailable: z.boolean().optional(),
  unavailableReason: z.string().trim().max(200).optional(),
  customizationConfig: customizationConfigSchema.optional(),
});

managerRouter.patch('/menu/:foodId', (req: AuthenticatedRequest, res) => {
  const foodId = Number(req.params.foodId);
  if (!Number.isInteger(foodId) || foodId <= 0) {
    res.status(400).json({ error: 'Invalid food item ID' });
    return;
  }

  const parsed = updateFoodSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid update payload' });
    return;
  }

  const staff = req.staffUser!;
  const db = getDb();

  const existing = db
    .prepare('SELECT id FROM food_items WHERE id = ? AND restaurant_id = ?')
    .get(foodId, staff.restaurantId);
  if (!existing) {
    res.status(404).json({ error: 'Food item not found' });
    return;
  }

  runInTransaction((tx) => {
    const d = parsed.data;
    if (d.categoryId !== undefined) {
      tx.prepare("UPDATE food_items SET category_id = ?, updated_at = datetime('now') WHERE id = ?").run(
        d.categoryId,
        foodId
      );
    }
    if (d.name !== undefined) {
      tx.prepare("UPDATE food_items SET name = ?, updated_at = datetime('now') WHERE id = ?").run(d.name, foodId);
    }
    if (d.description !== undefined) {
      tx.prepare("UPDATE food_items SET description = ?, updated_at = datetime('now') WHERE id = ?").run(
        d.description,
        foodId
      );
    }
    if (d.priceCents !== undefined) {
      tx.prepare("UPDATE food_items SET price_cents = ?, updated_at = datetime('now') WHERE id = ?").run(
        d.priceCents,
        foodId
      );
    }
    if (d.dietType !== undefined) {
      tx.prepare("UPDATE food_items SET diet_type = ?, updated_at = datetime('now') WHERE id = ?").run(
        d.dietType,
        foodId
      );
    }
    if (d.imageUrl !== undefined) {
      tx.prepare("UPDATE food_items SET image_url = ?, updated_at = datetime('now') WHERE id = ?").run(
        d.imageUrl,
        foodId
      );
    }
    if (d.isCombo !== undefined) {
      tx.prepare("UPDATE food_items SET is_combo = ?, updated_at = datetime('now') WHERE id = ?").run(
        d.isCombo ? 1 : 0,
        foodId
      );
    }
    if (d.customizationConfig !== undefined) {
      tx.prepare(
        "UPDATE food_items SET customization_config_json = ?, updated_at = datetime('now') WHERE id = ?"
      ).run(JSON.stringify(d.customizationConfig), foodId);
    }
    if (d.isAvailable !== undefined || d.unavailableReason !== undefined) {
      tx.prepare(
        `INSERT INTO food_availability (food_item_id, restaurant_id, is_available, unavailable_reason, updated_by_user_id)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(food_item_id) DO UPDATE SET
           is_available = COALESCE(?, is_available),
           unavailable_reason = COALESCE(?, unavailable_reason),
           updated_by_user_id = excluded.updated_by_user_id,
           updated_at = datetime('now')`
      ).run(
        foodId,
        staff.restaurantId,
        d.isAvailable === undefined ? 1 : d.isAvailable ? 1 : 0,
        d.unavailableReason ?? '',
        staff.userId,
        d.isAvailable === undefined ? null : d.isAvailable ? 1 : 0,
        d.unavailableReason ?? null
      );
    }
  }, db);

  emitRealtimeEvent(staff.restaurantId, { roles: ['MANAGER', 'WAITER', 'CHEF'] }, 'menu:updated', { foodId });
  res.json({ ok: true });
});

// Offers & Combos
managerRouter.get('/offers', (req: AuthenticatedRequest, res) => {
  const db = getDb();
  const offers = db
    .prepare(
      `SELECT o.*, fi.name AS food_item_name
       FROM offers o
       LEFT JOIN food_items fi ON fi.id = o.food_item_id
       WHERE o.restaurant_id = ?
       ORDER BY o.id DESC`
    )
    .all(req.staffUser!.restaurantId);
  res.json({ offers });
});

const offerSchema = z.object({
  title: z.string().trim().min(2).max(120),
  description: z.string().trim().min(3).max(300),
  offerType: z.enum(['PERCENT_DISCOUNT', 'FLAT_DISCOUNT', 'COMBO']),
  discountPercent: z.number().min(0).max(90).default(0),
  discountCents: z.number().int().min(0).default(0),
  minOrderCents: z.number().int().min(0).default(0),
  foodItemId: z.number().int().positive().nullable().optional(),
  validFrom: z.string().min(8),
  validUntil: z.string().min(8),
  isActive: z.boolean().default(true),
});

managerRouter.post('/offers', (req: AuthenticatedRequest, res) => {
  const parsed = offerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid offer payload' });
    return;
  }

  const d = parsed.data;
  const db = getDb();
  const ins = db
    .prepare(
      `INSERT INTO offers
       (restaurant_id, title, description, offer_type, discount_percent, discount_cents, min_order_cents, food_item_id, valid_from, valid_until, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      req.staffUser!.restaurantId,
      d.title,
      d.description,
      d.offerType,
      d.discountPercent,
      d.discountCents,
      d.minOrderCents,
      d.foodItemId ?? null,
      d.validFrom,
      d.validUntil,
      d.isActive ? 1 : 0
    );

  res.status(201).json({ id: Number(ins.lastInsertRowid) });
});

managerRouter.patch('/offers/:offerId', (req: AuthenticatedRequest, res) => {
  const offerId = Number(req.params.offerId);
  const isActive = Boolean(req.body?.isActive);
  const db = getDb();
  const upd = db
    .prepare('UPDATE offers SET is_active = ? WHERE id = ? AND restaurant_id = ?')
    .run(isActive ? 1 : 0, offerId, req.staffUser!.restaurantId);

  if (upd.changes === 0) {
    res.status(404).json({ error: 'Offer not found' });
    return;
  }
  res.json({ ok: true });
});

// Feedback & Tips
managerRouter.get('/feedback', (req: AuthenticatedRequest, res) => {
  const restaurantId = req.staffUser!.restaurantId;
  const db = getDb();

  const reviews = db
    .prepare(
      `SELECT r.id, r.session_id, r.food_item_id, fi.name AS food_item_name,
              r.rating, r.comment, r.suggestion, r.created_at, t.table_number
       FROM reviews r
       JOIN customer_sessions cs ON cs.id = r.session_id
       JOIN tables t ON t.id = cs.table_id
       LEFT JOIN food_items fi ON fi.id = r.food_item_id
       WHERE r.restaurant_id = ?
       ORDER BY r.id DESC
       LIMIT 100`
    )
    .all(restaurantId);

  const tips = db
    .prepare(
      `SELECT tp.id, tp.session_id, tp.bill_id, tp.amount_cents, tp.created_at, t.table_number
       FROM tips tp
       JOIN customer_sessions cs ON cs.id = tp.session_id
       JOIN tables t ON t.id = cs.table_id
       WHERE tp.restaurant_id = ?
       ORDER BY tp.id DESC
       LIMIT 100`
    )
    .all(restaurantId);

  res.json({ reviews, tips });
});

// Searchable Order History
managerRouter.get('/orders', (req: AuthenticatedRequest, res) => {
  const restaurantId = req.staffUser!.restaurantId;
  const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
  const status = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : '';
  const db = getDb();

  const rows = db
    .prepare(
      `SELECT o.id, o.session_id, o.table_id, t.table_number, o.status, o.priority,
              o.subtotal_cents, o.discount_cents, o.tax_cents, o.total_cents,
              o.created_at, o.updated_at,
              b.status AS bill_status,
              (SELECT p.method FROM payments p WHERE p.bill_id = b.id AND p.status = 'VERIFIED' ORDER BY p.id DESC LIMIT 1) AS payment_method,
              (SELECT p.provider_ref FROM payments p WHERE p.bill_id = b.id AND p.status = 'VERIFIED' ORDER BY p.id DESC LIMIT 1) AS payment_ref
       FROM orders o
       JOIN tables t ON t.id = o.table_id
       LEFT JOIN bills b ON b.session_id = o.session_id
       WHERE o.restaurant_id = ?
       ORDER BY o.id DESC
       LIMIT 150`
    )
    .all(restaurantId) as Array<Record<string, unknown>>;

  const getItems = db.prepare(
    `SELECT item_name_snapshot, quantity, unit_price_cents, line_total_cents
     FROM order_items WHERE order_id = ?`
  );
  const getHistory = db.prepare(
    `SELECT from_status, to_status, note, changed_at
     FROM order_status_history WHERE order_id = ? ORDER BY id ASC`
  );

  let enriched: Array<
    Record<string, unknown> & { items: Array<{ item_name_snapshot: string }>; history: unknown[] }
  > = rows.map((r) => ({
    ...r,
    items: getItems.all(Number(r.id)) as Array<{ item_name_snapshot: string }>,
    history: getHistory.all(Number(r.id)),
  }));

  if (status && status !== 'ALL') {
    enriched = enriched.filter((r) => r.status === status);
  }
  if (q) {
    enriched = enriched.filter(
      (r) =>
        String(r.id).includes(q) ||
        String(r.table_number).toLowerCase().includes(q) ||
        r.items.some((i) => i.item_name_snapshot.toLowerCase().includes(q))
    );
  }

  res.json({ orders: enriched });
});

// QR Code Management
managerRouter.get('/qr-codes', async (req: AuthenticatedRequest, res) => {
  const restaurantId = req.staffUser!.restaurantId;
  const db = getDb();

  const rows = db
    .prepare(
      `SELECT t.id AS table_id, t.table_number, t.capacity, t.status AS table_status,
              q.id AS qr_code_id, q.qr_token, q.signature, q.is_active, q.created_at
       FROM tables t
       LEFT JOIN qr_codes q ON q.table_id = t.id AND q.is_active = 1
       WHERE t.restaurant_id = ?
       ORDER BY t.id ASC`
    )
    .all(restaurantId) as Array<{
    table_id: number;
    table_number: string;
    capacity: number;
    table_status: string;
    qr_code_id: number | null;
    qr_token: string | null;
    signature: string | null;
    is_active: number | null;
    created_at: string | null;
  }>;

  const result = await Promise.all(
    rows.map(async (r) => {
      if (!r.qr_token || !r.signature) {
        return { ...r, qrPayload: null, qrDataUrl: null };
      }
      const qrPayload = buildQrString(restaurantId, r.table_id, r.qr_token, r.signature);
      const qrDataUrl = await QRCode.toDataURL(qrPayload, { width: 260, margin: 2 });
      return {
        ...r,
        qrPayload,
        qrDataUrl,
      };
    })
  );

  res.json({ tables: result });
});

const createTableSchema = z.object({
  tableNumber: z.string().trim().min(1).max(20),
  capacity: z.number().int().min(1).max(24),
});

managerRouter.post('/tables', async (req: AuthenticatedRequest, res) => {
  const parsed = createTableSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid table details' });
    return;
  }

  const restaurantId = req.staffUser!.restaurantId;
  const db = getDb();

  try {
    const created = runInTransaction((tx) => {
      const tRes = tx
        .prepare(
          `INSERT INTO tables (restaurant_id, table_number, capacity, status)
           VALUES (?, ?, ?, 'AVAILABLE')`
        )
        .run(restaurantId, parsed.data.tableNumber, parsed.data.capacity);
      const tableId = Number(tRes.lastInsertRowid);
      const qrToken = `qr_${restaurantId}_${parsed.data.tableNumber.toLowerCase()}_${crypto
        .randomBytes(6)
        .toString('hex')}`;
      const signature = signQrPayload(restaurantId, tableId, qrToken);
      tx.prepare(
        `INSERT INTO qr_codes (restaurant_id, table_id, qr_token, signature, is_active)
         VALUES (?, ?, ?, ?, 1)`
      ).run(restaurantId, tableId, qrToken, signature);

      return { tableId, qrToken, signature };
    }, db);

    const qrPayload = buildQrString(restaurantId, created.tableId, created.qrToken, created.signature);
    const qrDataUrl = await QRCode.toDataURL(qrPayload, { width: 260, margin: 2 });

    res.status(201).json({ ...created, qrPayload, qrDataUrl });
  } catch {
    res.status(409).json({ error: 'Table number already exists for this restaurant.' });
  }
});

managerRouter.post('/qr-codes/:tableId/rotate', async (req: AuthenticatedRequest, res) => {
  const tableId = Number(req.params.tableId);
  const restaurantId = req.staffUser!.restaurantId;
  const db = getDb();

  const table = db
    .prepare('SELECT id, table_number FROM tables WHERE id = ? AND restaurant_id = ?')
    .get(tableId, restaurantId) as { id: number; table_number: string } | undefined;

  if (!table) {
    res.status(404).json({ error: 'Table not found' });
    return;
  }

  const rotated = runInTransaction((tx) => {
    const oldQrIds = (
      tx
        .prepare('SELECT id FROM qr_codes WHERE table_id = ? AND restaurant_id = ?')
        .all(tableId, restaurantId) as Array<{ id: number }>
    ).map((r) => r.id);

    let revokedSessionIds: number[] = [];
    if (oldQrIds.length > 0) {
      const openRows = tx
        .prepare(
          `SELECT id FROM customer_sessions
           WHERE restaurant_id = ? AND table_id = ?
             AND status IN ('PENDING_VERIFICATION', 'OTP_SENT', 'VERIFIED', 'BILL_REQUESTED')`
        )
        .all(restaurantId, tableId) as Array<{ id: number }>;
      revokedSessionIds = openRows.map((r) => r.id);

      if (revokedSessionIds.length > 0) {
        tx.prepare(
          `UPDATE customer_sessions
           SET status = 'CLOSED',
               session_token_hash = NULL,
               closed_at = datetime('now')
           WHERE restaurant_id = ? AND table_id = ?
             AND status IN ('PENDING_VERIFICATION', 'OTP_SENT', 'VERIFIED', 'BILL_REQUESTED')`
        ).run(restaurantId, tableId);

        const lockOtp = tx.prepare(
          `UPDATE otp_verifications SET attempts = max_attempts
           WHERE session_id = ? AND verified_at IS NULL`
        );
        for (const sid of revokedSessionIds) {
          lockOtp.run(sid);
        }
      }
    }

    tx.prepare('UPDATE qr_codes SET is_active = 0 WHERE table_id = ? AND restaurant_id = ?').run(
      tableId,
      restaurantId
    );
    const qrToken = `qr_${restaurantId}_${table.table_number.toLowerCase()}_${crypto
      .randomBytes(6)
      .toString('hex')}`;
    const signature = signQrPayload(restaurantId, tableId, qrToken);
    tx.prepare(
      `INSERT INTO qr_codes (restaurant_id, table_id, qr_token, signature, is_active)
       VALUES (?, ?, ?, ?, 1)`
    ).run(restaurantId, tableId, qrToken, signature);
    return { qrToken, signature, revokedSessionIds };
  }, db);

  for (const sid of rotated.revokedSessionIds) {
    disconnectCustomerSessionSockets(sid, 'qr_rotated');
  }

  emitRealtimeEvent(restaurantId, { roles: ['WAITER', 'MANAGER'] }, 'table:updated', { tableId });

  const qrPayload = buildQrString(restaurantId, tableId, rotated.qrToken, rotated.signature);
  const qrDataUrl = await QRCode.toDataURL(qrPayload, { width: 260, margin: 2 });
  res.json({ tableId, qrToken: rotated.qrToken, signature: rotated.signature, qrPayload, qrDataUrl });
});

// AI Recommendations — Strictly gated on real GEMINI_API_KEY and real DB data
managerRouter.post('/ai-recommendations', async (req: AuthenticatedRequest, res) => {
  if (!env.geminiApiKey) {
    res.status(503).json({
      error: 'AI API key is not configured.',
      code: 'CREDENTIALS_MISSING',
      missingCredentials: ['GEMINI_API_KEY'],
      note: 'No synthetic AI recommendations were generated. Configure GEMINI_API_KEY in server/.env to analyze real sales and customer reviews.',
    });
    return;
  }

  const restaurantId = req.staffUser!.restaurantId;
  const db = getDb();

  const salesSummary = db
    .prepare(
      `SELECT fi.name, fi.avg_rating, fi.rating_count,
              COALESCE(SUM(oi.quantity), 0) AS units_sold
       FROM food_items fi
       LEFT JOIN order_items oi ON oi.food_item_id = fi.id
       LEFT JOIN orders o ON o.id = oi.order_id AND o.status != 'CANCELLED'
       WHERE fi.restaurant_id = ?
       GROUP BY fi.id`
    )
    .all(restaurantId);

  const recentReviews = db
    .prepare(
      `SELECT rating, comment, suggestion
       FROM reviews
       WHERE restaurant_id = ? AND (comment != '' OR suggestion != '')
       ORDER BY id DESC LIMIT 20`
    )
    .all(restaurantId);

  const prompt = `You are a restaurant operations analyst. Based ONLY on this real database sales and review data, give 4 concise, practical recommendations for menu pricing, kitchen prep, and customer satisfaction.

Sales data: ${JSON.stringify(salesSummary)}
Customer reviews: ${JSON.stringify(recentReviews)}`;

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        env.geminiModel
      )}:generateContent?key=${encodeURIComponent(env.geminiApiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
        }),
      }
    );

    const data = (await response.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      error?: { message?: string };
    };

    if (!response.ok) {
      res.status(502).json({ error: data.error?.message ?? 'Gemini API request failed' });
      return;
    }

    const text = data.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    res.json({ recommendations: text, generatedAt: new Date().toISOString() });
  } catch (err) {
    res.status(502).json({
      error: `AI request failed: ${err instanceof Error ? err.message : 'Network error'}`,
    });
  }
});

// Restaurant Info Management
managerRouter.get('/restaurant', (req: AuthenticatedRequest, res) => {
  const db = getDb();
  const restaurant = db
    .prepare('SELECT id, name, slug, address, phone, currency, tax_rate FROM restaurants WHERE id = ?')
    .get(req.staffUser!.restaurantId);
  res.json({ restaurant, integrations: getExternalIntegrationsStatus() });
});

const updateRestaurantSchema = z.object({
  name: z.string().trim().min(2).max(120),
  address: z.string().trim().min(4).max(240),
  phone: z.string().trim().min(5).max(40),
  taxRate: z.number().min(0).max(0.5),
});

managerRouter.patch('/restaurant', (req: AuthenticatedRequest, res) => {
  const parsed = updateRestaurantSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid restaurant info' });
    return;
  }

  const db = getDb();
  db.prepare(
    `UPDATE restaurants
     SET name = ?, address = ?, phone = ?, tax_rate = ?
     WHERE id = ?`
  ).run(
    parsed.data.name,
    parsed.data.address,
    parsed.data.phone,
    parsed.data.taxRate,
    req.staffUser!.restaurantId
  );

  res.json({ ok: true });
});

