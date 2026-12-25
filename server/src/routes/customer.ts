import { Router } from 'express';
import { z } from 'zod';
import { getDb, runInTransaction } from '../db/connection.js';
import { parseCustomizationConfig } from '../db/schema.js';
import { env, getExternalIntegrationsStatus } from '../config/env.js';
import {
  sha256Hex,
  signCustomerSessionJwt,
  verifyCustomerSessionJwt,
  verifyQrSignature,
} from '../services/crypto.js';
import { AuthenticatedRequest, requireCustomerSession } from '../middleware/auth.js';
import {
  disconnectCustomerSessionSockets,
  emitRealtimeEvent,
  notifyAndEmit,
} from '../realtime/socket.js';

function customerCookieOptions() {
  const isProd = env.nodeEnv === 'production';
  return {
    httpOnly: true,
    sameSite: (isProd ? 'none' : 'lax') as 'none' | 'lax',
    secure: isProd,
    path: '/',
  };
}

function extractPresentedCustomerToken(req: AuthenticatedRequest): string | null {
  const customHeader = req.headers['x-customer-session'];
  if (typeof customHeader === 'string' && customHeader.trim().length > 0) {
    return customHeader.trim();
  }
  const altHeader = req.headers['x-customer-authorization'];
  if (typeof altHeader === 'string' && altHeader.startsWith('Bearer ')) {
    return altHeader.slice(7).trim();
  }
  const cookieVal = req.cookies?.res_customer_token;
  if (typeof cookieVal === 'string' && cookieVal.length > 0) {
    return cookieVal;
  }
  return null;
}

export const customerRouter = Router();

const qrVerifySchema = z.object({
  qrPayload: z.string().min(1),
  guestName: z.string().trim().min(1).max(80).optional(),
});

function parseQrInput(raw: string): {
  restaurantId: number;
  tableId: number;
  qrToken: string;
  signature: string;
} | null {
  const trimmed = raw.trim();
  // Try JSON payload directly
  try {
    const obj = JSON.parse(trimmed);
    if (
      obj &&
      typeof obj.restaurantId === 'number' &&
      typeof obj.tableId === 'number' &&
      typeof obj.qrToken === 'string' &&
      typeof obj.signature === 'string'
    ) {
      return {
        restaurantId: obj.restaurantId,
        tableId: obj.tableId,
        qrToken: obj.qrToken,
        signature: obj.signature,
      };
    }
  } catch {
    // Try URL query parameter ?qr=... or ?restaurantId=...
  }

  try {
    const url = new URL(trimmed);
    const embedded = url.searchParams.get('qr');
    if (embedded) {
      return parseQrInput(embedded);
    }
    const restaurantId = Number(url.searchParams.get('restaurantId'));
    const tableId = Number(url.searchParams.get('tableId'));
    const qrToken = (url.searchParams.get('qrToken') ?? '').trim();
    const signature = (url.searchParams.get('signature') ?? '').trim();
    if (
      Number.isInteger(restaurantId) &&
      restaurantId > 0 &&
      Number.isInteger(tableId) &&
      tableId > 0 &&
      qrToken &&
      signature
    ) {
      return { restaurantId, tableId, qrToken, signature };
    }
  } catch {
    // not a valid URL
  }
  return null;
}

customerRouter.post('/qr/verify', (req, res) => {
  const parsed = qrVerifySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'QR payload is required' });
    return;
  }

  const qr = parseQrInput(parsed.data.qrPayload);
  if (!qr) {
    res.status(400).json({ error: 'Invalid QR code format. Please scan a valid restaurant table QR code.' });
    return;
  }

  if (!verifyQrSignature(qr.restaurantId, qr.tableId, qr.qrToken, qr.signature)) {
    res.status(400).json({ error: 'QR code signature check failed. Tampered or invalid QR code.' });
    return;
  }

  const db = getDb();
  const qrRow = db
    .prepare(
      `SELECT q.id AS qr_code_id, q.restaurant_id, q.table_id, q.is_active AS qr_active,
              t.table_number, t.capacity, t.status AS table_status,
              r.name AS restaurant_name, r.address, r.currency, r.tax_rate, r.is_active AS rest_active
       FROM qr_codes q
       JOIN tables t ON t.id = q.table_id
       JOIN restaurants r ON r.id = q.restaurant_id
       WHERE q.qr_token = ? AND q.restaurant_id = ? AND q.table_id = ?`
    )
    .get(qr.qrToken, qr.restaurantId, qr.tableId) as
    | {
        qr_code_id: number;
        restaurant_id: number;
        table_id: number;
        qr_active: number;
        table_number: string;
        capacity: number;
        table_status: string;
        restaurant_name: string;
        address: string;
        currency: string;
        tax_rate: number;
        rest_active: number;
      }
    | undefined;

  if (!qrRow || qrRow.qr_active !== 1 || qrRow.rest_active !== 1) {
    res.status(404).json({ error: 'This table QR code is inactive or unrecognized.' });
    return;
  }

  const presentedToken = extractPresentedCustomerToken(req as AuthenticatedRequest);
  let presentedPayload: ReturnType<typeof verifyCustomerSessionJwt> | null = null;
  if (presentedToken) {
    try {
      presentedPayload = verifyCustomerSessionJwt(presentedToken);
    } catch {
      presentedPayload = null;
    }
  }

  // Transactionally create a new pending session unless the caller already holds the valid active session token for this table.
  // Never allow an unauthenticated or concurrent scan to hijack or overwrite another customer's active session.
  const result = runInTransaction((tx) => {
    const existingOpen = tx
      .prepare(
        `SELECT id, status, qr_code_id, session_token_hash
         FROM customer_sessions
         WHERE restaurant_id = ? AND table_id = ?
           AND status IN ('PENDING_VERIFICATION', 'OTP_SENT', 'VERIFIED', 'BILL_REQUESTED')
         ORDER BY id DESC LIMIT 1`
      )
      .get(qrRow.restaurant_id, qrRow.table_id) as
      | {
          id: number;
          status: string;
          qr_code_id: number;
          session_token_hash: string | null;
        }
      | undefined;

    if (existingOpen) {
      const callerOwnsSession =
        Boolean(presentedToken) &&
        presentedPayload !== null &&
        presentedPayload.sessionId === existingOpen.id &&
        presentedPayload.restaurantId === qrRow.restaurant_id &&
        presentedPayload.tableId === qrRow.table_id &&
        existingOpen.qr_code_id === qrRow.qr_code_id &&
        Boolean(existingOpen.session_token_hash) &&
        existingOpen.session_token_hash === sha256Hex(presentedToken!);

      if (callerOwnsSession) {
        return {
          conflict: false as const,
          sessionId: existingOpen.id,
          status: existingOpen.status,
          token: presentedToken!,
        };
      }

      return {
        conflict: true as const,
        status: existingOpen.status,
      };
    }

    const ins = tx
      .prepare(
        `INSERT INTO customer_sessions (restaurant_id, table_id, qr_code_id, guest_name, status)
         VALUES (?, ?, ?, ?, 'PENDING_VERIFICATION')`
      )
      .run(
        qrRow.restaurant_id,
        qrRow.table_id,
        qrRow.qr_code_id,
        parsed.data.guestName ?? `Table ${qrRow.table_number} Guest`
      );
    const sessionId = Number(ins.lastInsertRowid);
    const token = signCustomerSessionJwt({
      sessionId,
      restaurantId: qrRow.restaurant_id,
      tableId: qrRow.table_id,
      role: 'CUSTOMER',
      phase: 'PENDING',
    });

    tx.prepare('UPDATE customer_sessions SET session_token_hash = ? WHERE id = ?').run(
      sha256Hex(token),
      sessionId
    );

    return { conflict: false as const, sessionId, status: 'PENDING_VERIFICATION', token };
  }, db);

  if (result.conflict) {
    res.status(409).json({
      error: `Table ${qrRow.table_number} already has an active session in progress. Ask your waiter to reset or settle the current table session before scanning.`,
    });
    return;
  }

  res.cookie('res_customer_token', result.token, {
    ...customerCookieOptions(),
    maxAge: 8 * 60 * 60 * 1000,
  });

  res.json({
    sessionId: result.sessionId,
    status: result.status,
    token: result.token,
    restaurant: {
      id: qrRow.restaurant_id,
      name: qrRow.restaurant_name,
      address: qrRow.address,
      currency: qrRow.currency,
      taxRate: qrRow.tax_rate,
    },
    table: {
      id: qrRow.table_id,
      tableNumber: qrRow.table_number,
      capacity: qrRow.capacity,
    },
  });
});

customerRouter.post(
  '/request-verification',
  requireCustomerSession({ allowPending: true }),
  (req: AuthenticatedRequest, res) => {
    const sess = req.customerSession!;
    const db = getDb();

    const row = db
      .prepare(
        `SELECT cs.id, cs.status, t.table_number
         FROM customer_sessions cs
         JOIN tables t ON t.id = cs.table_id
         WHERE cs.id = ?`
      )
      .get(sess.sessionId) as { id: number; status: string; table_number: string } | undefined;

    if (!row) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    if (row.status === 'VERIFIED' || row.status === 'BILL_REQUESTED') {
      res.json({ sessionId: row.id, status: row.status, alreadyVerified: true });
      return;
    }

    notifyAndEmit(
      {
        restaurantId: sess.restaurantId,
        targetRole: 'WAITER',
        targetSessionId: sess.sessionId,
        type: 'VERIFICATION_REQUEST',
        title: `Table ${row.table_number} Ready to Order`,
        message: `Customer at Table ${row.table_number} is requesting physical presence verification.`,
        payload: {
          sessionId: sess.sessionId,
          tableId: sess.tableId,
          tableNumber: row.table_number,
        },
      },
      'session:verification_requested',
      db
    );

    emitRealtimeEvent(
      sess.restaurantId,
      { roles: ['WAITER', 'MANAGER'] },
      'waiter:queue_updated',
      { sessionId: sess.sessionId, tableId: sess.tableId, tableNumber: row.table_number }
    );

    res.json({
      sessionId: row.id,
      status: row.status,
      message: 'Verification request sent to your waiter. Please wait for OTP.',
    });
  }
);

const verifyOtpSchema = z.object({
  otp: z.string().regex(/^\d{6}$/, 'Enter a 6-digit OTP'),
});

customerRouter.post(
  '/verify-otp',
  requireCustomerSession({ allowPending: true }),
  (req: AuthenticatedRequest, res) => {
    const parsed = verifyOtpSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid OTP format' });
      return;
    }

    const sess = req.customerSession!;
    const db = getDb();

    const outcome = runInTransaction((tx) => {
      const sessionRow = tx
        .prepare('SELECT id, status FROM customer_sessions WHERE id = ? AND restaurant_id = ? AND table_id = ?')
        .get(sess.sessionId, sess.restaurantId, sess.tableId) as
        | { id: number; status: string }
        | undefined;

      if (!sessionRow) {
        return { ok: false as const, code: 404, error: 'Table session not found.' };
      }
      if (sessionRow.status === 'CLOSED' || sessionRow.status === 'REJECTED') {
        return { ok: false as const, code: 403, error: `Session is ${sessionRow.status.toLowerCase()} and cannot verify an OTP.` };
      }
      if (sessionRow.status === 'VERIFIED' || sessionRow.status === 'BILL_REQUESTED') {
        return { ok: false as const, code: 409, error: 'Session is already verified.' };
      }
      if (sessionRow.status !== 'OTP_SENT') {
        return { ok: false as const, code: 400, error: 'No OTP has been issued yet. Ask the waiter to verify your table.' };
      }

      const otpRow = tx
        .prepare(
          `SELECT id, otp_hash, expires_at, attempts, max_attempts, verified_at
           FROM otp_verifications
           WHERE session_id = ? AND restaurant_id = ?
           ORDER BY id DESC LIMIT 1`
        )
        .get(sess.sessionId, sess.restaurantId) as
        | {
            id: number;
            otp_hash: string;
            expires_at: string;
            attempts: number;
            max_attempts: number;
            verified_at: string | null;
          }
        | undefined;

      if (!otpRow) {
        return { ok: false as const, code: 400, error: 'No OTP has been issued yet. Ask the waiter to verify your table.' };
      }

      if (otpRow.verified_at) {
        return { ok: false as const, code: 400, error: 'OTP already used.' };
      }

      if (otpRow.attempts >= otpRow.max_attempts) {
        return { ok: false as const, code: 429, error: 'Maximum OTP attempts exceeded. Request a new verification from the waiter.' };
      }

      const expired = new Date(otpRow.expires_at).getTime() < Date.now();
      if (expired) {
        return { ok: false as const, code: 400, error: 'OTP has expired. Ask the waiter to generate a new OTP.' };
      }

      if (sha256Hex(parsed.data.otp) !== otpRow.otp_hash) {
        tx.prepare('UPDATE otp_verifications SET attempts = attempts + 1 WHERE id = ?').run(otpRow.id);
        const remaining = otpRow.max_attempts - (otpRow.attempts + 1);
        return {
          ok: false as const,
          code: 400,
          error: `Incorrect OTP. ${Math.max(0, remaining)} attempt(s) remaining.`,
        };
      }

      // Rotate customer session token on successful OTP verification so pre-OTP token becomes invalid
      const rotatedToken = signCustomerSessionJwt({
        sessionId: sess.sessionId,
        restaurantId: sess.restaurantId,
        tableId: sess.tableId,
        role: 'CUSTOMER',
        phase: 'VERIFIED',
      });
      const rotatedTokenHash = sha256Hex(rotatedToken);

      tx.prepare("UPDATE otp_verifications SET verified_at = datetime('now') WHERE id = ?").run(otpRow.id);
      tx.prepare(
        "UPDATE customer_sessions SET status = 'VERIFIED', verified_at = datetime('now'), session_token_hash = ? WHERE id = ?"
      ).run(rotatedTokenHash, sess.sessionId);
      tx.prepare("UPDATE tables SET status = 'OCCUPIED', updated_at = datetime('now') WHERE id = ?").run(
        sess.tableId
      );

      // Ensure an open bill exists for this session
      tx.prepare(
        `INSERT OR IGNORE INTO bills (restaurant_id, session_id, table_id, status)
         VALUES (?, ?, ?, 'OPEN')`
      ).run(sess.restaurantId, sess.sessionId, sess.tableId);

      return { ok: true as const, rotatedToken, rotatedTokenHash };
    }, db);

    if (!outcome.ok) {
      res.status(outcome.code).json({ error: outcome.error });
      return;
    }

    disconnectCustomerSessionSockets(sess.sessionId, 'token_rotated', outcome.rotatedTokenHash);

    res.cookie('res_customer_token', outcome.rotatedToken, {
      ...customerCookieOptions(),
      maxAge: 8 * 60 * 60 * 1000,
    });

    emitRealtimeEvent(
      sess.restaurantId,
      { roles: ['WAITER', 'MANAGER'] },
      'session:verified',
      { sessionId: sess.sessionId, tableId: sess.tableId, status: 'VERIFIED' }
    );

    res.json({ verified: true, status: 'VERIFIED', token: outcome.rotatedToken });
  }
);

customerRouter.post(
  '/logout',
  requireCustomerSession({ allowPending: true, allowClosed: true }),
  (req: AuthenticatedRequest, res) => {
    const sess = req.customerSession!;
    const db = getDb();

    runInTransaction((tx) => {
      tx.prepare(
        `UPDATE customer_sessions
         SET status = CASE WHEN status = 'REJECTED' THEN 'REJECTED' ELSE 'CLOSED' END,
             session_token_hash = NULL,
             closed_at = COALESCE(closed_at, datetime('now'))
         WHERE id = ? AND restaurant_id = ?`
      ).run(sess.sessionId, sess.restaurantId);

      tx.prepare(
        `UPDATE otp_verifications SET attempts = max_attempts
         WHERE session_id = ? AND verified_at IS NULL`
      ).run(sess.sessionId);
    }, db);

    disconnectCustomerSessionSockets(sess.sessionId, 'customer_logout');
    emitRealtimeEvent(
      sess.restaurantId,
      { roles: ['WAITER', 'MANAGER'] },
      'waiter:queue_updated',
      { sessionId: sess.sessionId, tableId: sess.tableId, status: 'CLOSED' }
    );

    res.clearCookie('res_customer_token', customerCookieOptions());
    res.json({ ok: true, status: 'CLOSED' });
  }
);

customerRouter.get(
  '/session',
  requireCustomerSession({ allowPending: true, allowClosed: true }),
  (req: AuthenticatedRequest, res) => {
    const sess = req.customerSession!;
    const db = getDb();

    const sessionRow = db
      .prepare(
        `SELECT cs.id, cs.restaurant_id, cs.table_id, cs.guest_name, cs.status, cs.created_at, cs.verified_at,
                t.table_number, t.capacity,
                r.name AS restaurant_name, r.address, r.phone, r.currency, r.tax_rate
         FROM customer_sessions cs
         JOIN tables t ON t.id = cs.table_id
         JOIN restaurants r ON r.id = cs.restaurant_id
         WHERE cs.id = ?`
      )
      .get(sess.sessionId) as Record<string, unknown> | undefined;

    if (!sessionRow) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    const latestOtp = db
      .prepare(
        `SELECT expires_at, attempts, max_attempts, verified_at
         FROM otp_verifications WHERE session_id = ? ORDER BY id DESC LIMIT 1`
      )
      .get(sess.sessionId) as Record<string, unknown> | undefined;

    const orders = db
      .prepare(
        `SELECT o.id, o.status, o.priority, o.subtotal_cents, o.discount_cents, o.tax_cents, o.total_cents, o.created_at, o.updated_at
         FROM orders o
         WHERE o.session_id = ?
         ORDER BY o.id DESC`
      )
      .all(sess.sessionId) as Array<Record<string, unknown>>;

    const getItems = db.prepare(
      `SELECT oi.id, oi.food_item_id, oi.item_name_snapshot, oi.unit_price_cents, oi.quantity, oi.line_total_cents,
              (SELECT pi.instruction FROM preparation_instructions pi WHERE pi.order_item_id = oi.id LIMIT 1) AS instruction
       FROM order_items oi
       WHERE oi.order_id = ?`
    );
    const getOrderNote = db.prepare(
      `SELECT instruction FROM preparation_instructions WHERE order_id = ? AND order_item_id IS NULL`
    );

    const enrichedOrders = orders.map((o) => ({
      ...o,
      items: getItems.all(Number(o.id)),
      orderNotes: (getOrderNote.all(Number(o.id)) as Array<{ instruction: string }>).map((n) => n.instruction),
    }));

    const bill = db
      .prepare(
        `SELECT id, subtotal_cents, discount_cents, tax_cents, tip_cents, total_cents, status
         FROM bills WHERE session_id = ?`
      )
      .get(sess.sessionId) as Record<string, unknown> | undefined;

    const payments = bill
      ? db
          .prepare(
            `SELECT id, method, amount_cents, status, provider_ref, error_message, created_at, verified_at
             FROM payments WHERE bill_id = ? ORDER BY id DESC`
          )
          .all(Number(bill.id))
      : [];

    const existingReviews = db
      .prepare('SELECT id, food_item_id, rating, comment, suggestion, created_at FROM reviews WHERE session_id = ?')
      .all(sess.sessionId);

    res.json({
      session: sessionRow,
      otpState: latestOtp ?? null,
      orders: enrichedOrders,
      bill: bill ?? null,
      payments,
      reviews: existingReviews,
      integrations: getExternalIntegrationsStatus(),
    });
  }
);

customerRouter.get('/menu', requireCustomerSession(), (req: AuthenticatedRequest, res) => {
  const sess = req.customerSession!;
  const db = getDb();

  const diet = typeof req.query.diet === 'string' ? req.query.diet.toUpperCase() : undefined;
  const categoryId = req.query.categoryId ? Number(req.query.categoryId) : undefined;
  const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
  const sort = typeof req.query.sort === 'string' ? req.query.sort : 'rating';
  const combosOnly = req.query.combosOnly === 'true';

  const categories = db
    .prepare(
      `SELECT id, name, sort_order
       FROM food_categories
       WHERE restaurant_id = ? AND is_active = 1
       ORDER BY sort_order ASC, id ASC`
    )
    .all(sess.restaurantId);

  let items = db
    .prepare(
      `SELECT fi.id, fi.category_id, fc.name AS category_name, fi.name, fi.description,
              fi.price_cents, fi.diet_type, fi.image_url, fi.prep_time_mins, fi.is_combo,
              fi.avg_rating, fi.rating_count, fi.customization_config_json,
              COALESCE(fa.is_available, 1) AS is_available,
              COALESCE(fa.unavailable_reason, '') AS unavailable_reason
       FROM food_items fi
       JOIN food_categories fc ON fc.id = fi.category_id
       LEFT JOIN food_availability fa ON fa.food_item_id = fi.id
       WHERE fi.restaurant_id = ?`
    )
    .all(sess.restaurantId) as Array<{
    id: number;
    category_id: number;
    category_name: string;
    name: string;
    description: string;
    price_cents: number;
    diet_type: string;
    image_url: string;
    prep_time_mins: number;
    is_combo: number;
    avg_rating: number;
    rating_count: number;
    customization_config_json: string;
    is_available: number;
    unavailable_reason: string;
  }>;

  if (diet === 'VEG' || diet === 'NON_VEG') {
    items = items.filter((i) => i.diet_type === diet);
  }
  if (categoryId && !Number.isNaN(categoryId)) {
    items = items.filter((i) => i.category_id === categoryId);
  }
  if (combosOnly) {
    items = items.filter((i) => i.is_combo === 1);
  }
  if (search) {
    items = items.filter(
      (i) =>
        i.name.toLowerCase().includes(search) ||
        i.description.toLowerCase().includes(search) ||
        i.category_name.toLowerCase().includes(search)
    );
  }

  if (sort === 'rating') {
    items.sort((a, b) => b.avg_rating - a.avg_rating || b.rating_count - a.rating_count);
  } else if (sort === 'price_asc') {
    items.sort((a, b) => a.price_cents - b.price_cents);
  } else if (sort === 'price_desc') {
    items.sort((a, b) => b.price_cents - a.price_cents);
  }

  const offers = db
    .prepare(
      `SELECT id, title, description, offer_type, discount_percent, discount_cents, min_order_cents, food_item_id, valid_from, valid_until
       FROM offers
       WHERE restaurant_id = ? AND is_active = 1
         AND datetime(valid_from) <= datetime('now')
         AND datetime(valid_until) >= datetime('now')
       ORDER BY id DESC`
    )
    .all(sess.restaurantId);

  const formattedItems = items.map(({ customization_config_json, ...rest }) => ({
    ...rest,
    customizationConfig: parseCustomizationConfig(customization_config_json, rest.category_name),
  }));

  res.json({ categories, items: formattedItems, offers });
});

const combinationsSchema = z.object({
  primaryFoodItemId: z.number().int().positive(),
  cartFoodItemIds: z.array(z.number().int().positive()).default([]),
});

function complementaryCategoryOrder(categoryName: string): string[] {
  const lower = categoryName.toLowerCase();
  if (lower.includes('biryani') || lower.includes('rice')) {
    return ['Starters', 'Beverages', 'Desserts'];
  }
  if (lower.includes('main')) {
    return ['Breads', 'Beverages', 'Desserts', 'Starters'];
  }
  if (lower.includes('starter')) {
    return ['Biryani & Rice', 'Mains', 'Beverages', 'Desserts'];
  }
  if (lower.includes('bread')) {
    return ['Mains', 'Beverages', 'Starters'];
  }
  if (lower.includes('beverage')) {
    return ['Starters', 'Biryani & Rice', 'Desserts'];
  }
  if (lower.includes('dessert')) {
    return ['Beverages', 'Starters'];
  }
  return ['Beverages', 'Desserts', 'Starters'];
}

customerRouter.post('/combinations', requireCustomerSession(), (req: AuthenticatedRequest, res) => {
  const parsed = combinationsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid combination request' });
    return;
  }

  const sess = req.customerSession!;
  const db = getDb();

  const primary = db
    .prepare(
      `SELECT fi.id, fi.name, fi.price_cents, fi.diet_type, fi.image_url, fi.is_combo,
              fc.name AS category_name, COALESCE(fa.is_available, 1) AS is_available
       FROM food_items fi
       JOIN food_categories fc ON fc.id = fi.category_id
       LEFT JOIN food_availability fa ON fa.food_item_id = fi.id
       WHERE fi.id = ? AND fi.restaurant_id = ?`
    )
    .get(parsed.data.primaryFoodItemId, sess.restaurantId) as
    | {
        id: number;
        name: string;
        price_cents: number;
        diet_type: string;
        image_url: string;
        is_combo: number;
        category_name: string;
        is_available: number;
      }
    | undefined;

  if (!primary || primary.is_available !== 1) {
    res.status(404).json({ error: 'Selected dish is unavailable or not found' });
    return;
  }

  // Do not interrupt with another combo popup if the user already added a full Combo item
  if (primary.is_combo === 1) {
    res.json({ primaryItem: primary, suggestedItems: [], suggestedTotalCents: 0, combinedTotalCents: primary.price_cents });
    return;
  }

  const excludeIds = new Set<number>([primary.id, ...parsed.data.cartFoodItemIds]);

  const candidates = db
    .prepare(
      `SELECT fi.id, fi.category_id, fc.name AS category_name, fi.name, fi.description,
              fi.price_cents, fi.diet_type, fi.image_url, fi.prep_time_mins, fi.is_combo,
              fi.avg_rating, fi.rating_count, fi.customization_config_json,
              COALESCE(fa.is_available, 1) AS is_available
       FROM food_items fi
       JOIN food_categories fc ON fc.id = fi.category_id
       LEFT JOIN food_availability fa ON fa.food_item_id = fi.id
       WHERE fi.restaurant_id = ?
         AND fi.is_combo = 0
         AND COALESCE(fa.is_available, 1) = 1
       ORDER BY fi.avg_rating DESC, fi.rating_count DESC, fi.id ASC`
    )
    .all(sess.restaurantId) as Array<{
    id: number;
    category_id: number;
    category_name: string;
    name: string;
    description: string;
    price_cents: number;
    diet_type: string;
    image_url: string;
    prep_time_mins: number;
    is_combo: number;
    avg_rating: number;
    rating_count: number;
    customization_config_json: string;
    is_available: number;
  }>;

  const availablePool = candidates.filter((c) => !excludeIds.has(c.id));
  const targetCategories = complementaryCategoryOrder(primary.category_name);
  const picked: typeof availablePool = [];

  for (const catName of targetCategories) {
    if (picked.length >= 3) break;
    const matches = availablePool.filter(
      (c) => c.category_name.toLowerCase() === catName.toLowerCase() && !picked.some((p) => p.id === c.id)
    );
    if (matches.length === 0) continue;
    // Prefer matching diet_type for savory courses; drinks/desserts are veg-friendly for everyone
    const dietMatch = matches.find((m) => m.diet_type === primary.diet_type);
    picked.push(dietMatch ?? matches[0]);
  }

  const suggestedItems = picked.map(({ customization_config_json, ...rest }) => ({
    ...rest,
    customizationConfig: parseCustomizationConfig(customization_config_json, rest.category_name),
  }));
  const suggestedTotalCents = suggestedItems.reduce((sum, i) => sum + i.price_cents, 0);

  res.json({
    primaryItem: primary,
    suggestedItems,
    suggestedTotalCents,
    combinedTotalCents: primary.price_cents + suggestedTotalCents,
  });
});

const aiRecommendSchema = z.object({
  selectedFoodItemId: z.number().int().positive().optional(),
  preferredDiet: z.enum(['ALL', 'VEG', 'NON_VEG']).default('ALL'),
  preferenceNote: z.string().trim().max(200).optional(),
  cartFoodItemIds: z.array(z.number().int().positive()).default([]),
});

customerRouter.post(
  '/ai-recommendations',
  requireCustomerSession(),
  async (req: AuthenticatedRequest, res) => {
    const parsed = aiRecommendSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid AI recommendation request' });
      return;
    }

    if (!env.geminiApiKey) {
      res.status(503).json({
        error: 'AI food recommendations are unavailable because GEMINI_API_KEY is not configured on the server.',
        code: 'CREDENTIALS_MISSING',
        missingCredentials: ['GEMINI_API_KEY'],
      });
      return;
    }

    const sess = req.customerSession!;
    const db = getDb();

    const availableRows = db
      .prepare(
        `SELECT fi.id, fi.category_id, fc.name AS category_name, fi.name, fi.description,
                fi.price_cents, fi.diet_type, fi.image_url, fi.prep_time_mins, fi.is_combo,
                fi.avg_rating, fi.rating_count, fi.customization_config_json,
                COALESCE(SUM(CASE WHEN o.status != 'CANCELLED' THEN oi.quantity ELSE 0 END), 0) AS units_sold
         FROM food_items fi
         JOIN food_categories fc ON fc.id = fi.category_id
         LEFT JOIN food_availability fa ON fa.food_item_id = fi.id
         LEFT JOIN order_items oi ON oi.food_item_id = fi.id
         LEFT JOIN orders o ON o.id = oi.order_id
         WHERE fi.restaurant_id = ? AND COALESCE(fa.is_available, 1) = 1
         GROUP BY fi.id
         ORDER BY units_sold DESC, fi.avg_rating DESC`
      )
      .all(sess.restaurantId) as Array<{
      id: number;
      category_id: number;
      category_name: string;
      name: string;
      description: string;
      price_cents: number;
      diet_type: string;
      image_url: string;
      prep_time_mins: number;
      is_combo: number;
      avg_rating: number;
      rating_count: number;
      customization_config_json: string;
      units_sold: number;
    }>;

    const dietFiltered =
      parsed.data.preferredDiet === 'ALL'
        ? availableRows
        : availableRows.filter((i) => i.diet_type === parsed.data.preferredDiet);

    const selectedDish = parsed.data.selectedFoodItemId
      ? availableRows.find((i) => i.id === parsed.data.selectedFoodItemId)
      : undefined;

    const catalogForPrompt = dietFiltered.map((i) => ({
      foodItemId: i.id,
      name: i.name,
      category: i.category_name,
      dietType: i.diet_type,
      priceInr: i.price_cents / 100,
      avgRating: i.avg_rating,
      unitsSold: i.units_sold,
      description: i.description,
    }));

    if (catalogForPrompt.length === 0) {
      res.json({ recommendations: [] });
      return;
    }

    const prompt = `You are a restaurant food recommendation assistant.
Recommend up to 3 complementary or popular dishes ONLY from the provided AVAILABLE_MENU JSON list.
NEVER invent dish names or IDs that are not in AVAILABLE_MENU.
Exclude items already in CART_IDS when possible.

Selected dish: ${selectedDish ? `${selectedDish.name} (${selectedDish.category_name}, ${selectedDish.diet_type})` : 'None yet'}
Preferred diet: ${parsed.data.preferredDiet}
Customer preference note: ${parsed.data.preferenceNote || 'None'}
CART_IDS: ${JSON.stringify(parsed.data.cartFoodItemIds)}
AVAILABLE_MENU: ${JSON.stringify(catalogForPrompt)}

Respond strictly as valid JSON with shape:
{"recommendations":[{"foodItemId":123,"reason":"short 1-sentence reason"}]}`;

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
            generationConfig: { responseMimeType: 'application/json' },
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

      const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}';
      const parsedAi = JSON.parse(rawText) as {
        recommendations?: Array<{ foodItemId?: number; reason?: string }>;
      };

      const itemMap = new Map(dietFiltered.map((i) => [i.id, i]));
      const hydrated = (parsedAi.recommendations ?? [])
        .map((rec) => {
          const item = rec.foodItemId ? itemMap.get(rec.foodItemId) : undefined;
          if (!item) return null;
          const { customization_config_json, ...rest } = item;
          return {
            item: {
              ...rest,
              is_available: 1,
              unavailable_reason: '',
              customizationConfig: parseCustomizationConfig(
                customization_config_json,
                rest.category_name
              ),
            },
            reason: typeof rec.reason === 'string' ? rec.reason : 'Popular complementary choice',
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .slice(0, 3);

      res.json({ recommendations: hydrated });
    } catch (err) {
      res.status(502).json({
        error: `AI recommendation request failed: ${
          err instanceof Error ? err.message : 'Network error'
        }`,
      });
    }
  }
);

const placeOrderSchema = z.object({
  idempotencyKey: z.string().min(8).max(128),
  priority: z.enum(['NORMAL', 'HIGH', 'RUSH']).default('NORMAL'),
  guestName: z.string().trim().min(1).max(80).optional(),
  orderNote: z.string().trim().max(300).optional(),
  offerId: z.number().int().positive().optional(),
  items: z
    .array(
      z.object({
        foodItemId: z.number().int().positive(),
        quantity: z.number().int().min(1).max(30),
        instruction: z.string().trim().max(240).optional(),
      })
    )
    .min(1, 'Cart cannot be empty'),
});

customerRouter.post('/orders', requireCustomerSession(), (req: AuthenticatedRequest, res) => {
  const parsed = placeOrderSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid order payload' });
    return;
  }

  const sess = req.customerSession!;
  const db = getDb();

  // Check duplicate / idempotency before starting write
  const duplicate = db
    .prepare('SELECT id, status, total_cents FROM orders WHERE idempotency_key = ?')
    .get(parsed.data.idempotencyKey) as { id: number; status: string; total_cents: number } | undefined;

  if (duplicate) {
    res.status(200).json({
      duplicatePrevented: true,
      order: duplicate,
      message: 'Order already recorded for this submission.',
    });
    return;
  }

  const outcome = runInTransaction((tx) => {
    if (parsed.data.guestName) {
      tx.prepare('UPDATE customer_sessions SET guest_name = ? WHERE id = ?').run(
        parsed.data.guestName,
        sess.sessionId
      );
    }

    const rest = tx
      .prepare('SELECT tax_rate FROM restaurants WHERE id = ?')
      .get(sess.restaurantId) as { tax_rate: number };
    const tableRow = tx
      .prepare('SELECT table_number FROM tables WHERE id = ?')
      .get(sess.tableId) as { table_number: string };

    const getFood = tx.prepare(
      `SELECT fi.id, fi.name, fi.price_cents, COALESCE(fa.is_available, 1) AS is_available,
              COALESCE(fa.unavailable_reason, '') AS unavailable_reason
       FROM food_items fi
       LEFT JOIN food_availability fa ON fa.food_item_id = fi.id
       WHERE fi.id = ? AND fi.restaurant_id = ?`
    );

    let subtotalCents = 0;
    const resolvedItems: Array<{
      foodItemId: number;
      name: string;
      unitPriceCents: number;
      quantity: number;
      lineTotalCents: number;
      instruction?: string;
    }> = [];

    for (const item of parsed.data.items) {
      const food = getFood.get(item.foodItemId, sess.restaurantId) as
        | {
            id: number;
            name: string;
            price_cents: number;
            is_available: number;
            unavailable_reason: string;
          }
        | undefined;

      if (!food) {
        return { ok: false as const, code: 404, error: `Food item #${item.foodItemId} does not exist.` };
      }
      if (food.is_available !== 1) {
        return {
          ok: false as const,
          code: 400,
          error: `"${food.name}" is currently unavailable${food.unavailable_reason ? `: ${food.unavailable_reason}` : '.'}`,
        };
      }

      const lineTotal = food.price_cents * item.quantity;
      subtotalCents += lineTotal;
      resolvedItems.push({
        foodItemId: food.id,
        name: food.name,
        unitPriceCents: food.price_cents,
        quantity: item.quantity,
        lineTotalCents: lineTotal,
        instruction: item.instruction,
      });
    }

    // Server-side offer validation & discount calculation
    let discountCents = 0;
    let appliedOfferId: number | null = null;
    if (parsed.data.offerId) {
      const offer = tx
        .prepare(
          `SELECT id, offer_type, discount_percent, discount_cents, min_order_cents, food_item_id
           FROM offers
           WHERE id = ? AND restaurant_id = ? AND is_active = 1
             AND datetime(valid_from) <= datetime('now')
             AND datetime(valid_until) >= datetime('now')`
        )
        .get(parsed.data.offerId, sess.restaurantId) as
        | {
            id: number;
            offer_type: string;
            discount_percent: number;
            discount_cents: number;
            min_order_cents: number;
            food_item_id: number | null;
          }
        | undefined;

      if (offer && subtotalCents >= offer.min_order_cents) {
        const comboSatisfied =
          !offer.food_item_id || resolvedItems.some((ri) => ri.foodItemId === offer.food_item_id);
        if (comboSatisfied) {
          appliedOfferId = offer.id;
          if (offer.offer_type === 'PERCENT_DISCOUNT') {
            discountCents = Math.round((subtotalCents * offer.discount_percent) / 100);
          } else {
            discountCents = Math.min(subtotalCents, offer.discount_cents);
          }
        }
      }
    }

    const taxableCents = Math.max(0, subtotalCents - discountCents);
    const taxCents = Math.round(taxableCents * rest.tax_rate);
    const totalCents = taxableCents + taxCents;

    const orderRes = tx
      .prepare(
        `INSERT INTO orders
         (restaurant_id, session_id, table_id, idempotency_key, status, priority, subtotal_cents, discount_cents, tax_cents, total_cents, applied_offer_id)
         VALUES (?, ?, ?, ?, 'PLACED', ?, ?, ?, ?, ?, ?)`
      )
      .run(
        sess.restaurantId,
        sess.sessionId,
        sess.tableId,
        parsed.data.idempotencyKey,
        parsed.data.priority,
        subtotalCents,
        discountCents,
        taxCents,
        totalCents,
        appliedOfferId
      );
    const orderId = Number(orderRes.lastInsertRowid);

    const insOrderItem = tx.prepare(
      `INSERT INTO order_items (order_id, food_item_id, item_name_snapshot, unit_price_cents, quantity, line_total_cents)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    const insPrep = tx.prepare(
      `INSERT INTO preparation_instructions (order_id, order_item_id, instruction)
       VALUES (?, ?, ?)`
    );

    for (const ri of resolvedItems) {
      const oiRes = insOrderItem.run(
        orderId,
        ri.foodItemId,
        ri.name,
        ri.unitPriceCents,
        ri.quantity,
        ri.lineTotalCents
      );
      if (ri.instruction && ri.instruction.length > 0) {
        insPrep.run(orderId, Number(oiRes.lastInsertRowid), ri.instruction);
      }
    }

    if (parsed.data.orderNote && parsed.data.orderNote.length > 0) {
      insPrep.run(orderId, null, parsed.data.orderNote);
    }

    tx.prepare(
      `INSERT INTO order_status_history (order_id, from_status, to_status, note)
       VALUES (?, NULL, 'PLACED', 'Customer submitted order')`
    ).run(orderId);

    // Recompute consolidated session bill from all non-cancelled orders
    const sums = tx
      .prepare(
        `SELECT COALESCE(SUM(subtotal_cents), 0) AS sub,
                COALESCE(SUM(discount_cents), 0) AS disc,
                COALESCE(SUM(tax_cents), 0) AS tax,
                COALESCE(SUM(total_cents), 0) AS tot
         FROM orders
         WHERE session_id = ? AND status != 'CANCELLED'`
      )
      .get(sess.sessionId) as { sub: number; disc: number; tax: number; tot: number };

    tx.prepare(
      `INSERT INTO bills (restaurant_id, session_id, table_id, subtotal_cents, discount_cents, tax_cents, tip_cents, total_cents, status)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'OPEN')
       ON CONFLICT(session_id) DO UPDATE SET
         subtotal_cents = excluded.subtotal_cents,
         discount_cents = excluded.discount_cents,
         tax_cents = excluded.tax_cents,
         total_cents = excluded.total_cents + bills.tip_cents,
         status = CASE WHEN bills.status = 'PAID' THEN 'OPEN' ELSE bills.status END,
         updated_at = datetime('now')`
    ).run(sess.restaurantId, sess.sessionId, sess.tableId, sums.sub, sums.disc, sums.tax, sums.tot);

    // If customer had requested bill earlier and ordered more food, revert session back to VERIFIED
    tx.prepare(
      `UPDATE customer_sessions SET status = 'VERIFIED' WHERE id = ? AND status = 'BILL_REQUESTED'`
    ).run(sess.sessionId);

    return {
      ok: true as const,
      order: {
        id: orderId,
        tableNumber: tableRow.table_number,
        status: 'PLACED',
        priority: parsed.data.priority,
        subtotalCents,
        discountCents,
        taxCents,
        totalCents,
        items: resolvedItems,
      },
    };
  }, db);

  if (!outcome.ok) {
    res.status(outcome.code).json({ error: outcome.error });
    return;
  }

  const itemCount = outcome.order.items.reduce((acc, i) => acc + i.quantity, 0);
  notifyAndEmit(
    {
      restaurantId: sess.restaurantId,
      targetRole: 'CHEF',
      type: 'ORDER_PLACED',
      title: `New Order #${outcome.order.id} (Table ${outcome.order.tableNumber})`,
      message: `${itemCount} item(s) incoming to kitchen`,
      payload: { orderId: outcome.order.id, tableNumber: outcome.order.tableNumber, itemCount },
    },
    'order:created',
    db
  );
  notifyAndEmit(
    {
      restaurantId: sess.restaurantId,
      targetRole: 'WAITER',
      type: 'ORDER_PLACED',
      title: `New Order #${outcome.order.id} (Table ${outcome.order.tableNumber})`,
      message: `Table ${outcome.order.tableNumber} placed an order (${itemCount} items).`,
      payload: { orderId: outcome.order.id, tableNumber: outcome.order.tableNumber, itemCount },
    },
    'order:created',
    db
  );
  emitRealtimeEvent(
    sess.restaurantId,
    { roles: ['MANAGER'], sessionId: sess.sessionId },
    'order:created',
    { orderId: outcome.order.id, status: 'PLACED', tableNumber: outcome.order.tableNumber }
  );

  res.status(201).json({ order: outcome.order });
});

customerRouter.post('/bill/request', requireCustomerSession(), (req: AuthenticatedRequest, res) => {
  const sess = req.customerSession!;
  const db = getDb();

  const row = runInTransaction((tx) => {
    const bill = tx
      .prepare('SELECT id, total_cents, status FROM bills WHERE session_id = ?')
      .get(sess.sessionId) as { id: number; total_cents: number; status: string } | undefined;

    if (!bill || bill.total_cents === 0) {
      return { ok: false as const, error: 'Place at least one order before requesting the bill.' };
    }

    if (bill.status === 'PAID') {
      return { ok: false as const, error: 'This bill has already been paid.' };
    }

    tx.prepare(
      "UPDATE customer_sessions SET status = 'BILL_REQUESTED' WHERE id = ? AND status = 'VERIFIED'"
    ).run(sess.sessionId);
    tx.prepare(
      "UPDATE bills SET status = 'PENDING_PAYMENT', updated_at = datetime('now') WHERE id = ?"
    ).run(bill.id);

    const table = tx
      .prepare('SELECT table_number FROM tables WHERE id = ?')
      .get(sess.tableId) as { table_number: string };

    return { ok: true as const, billId: bill.id, totalCents: bill.total_cents, tableNumber: table.table_number };
  }, db);

  if (!row.ok) {
    res.status(400).json({ error: row.error });
    return;
  }

  notifyAndEmit(
    {
      restaurantId: sess.restaurantId,
      targetRole: 'WAITER',
      targetSessionId: sess.sessionId,
      type: 'BILL_REQUESTED',
      title: `Bill Requested — Table ${row.tableNumber}`,
      message: `Table ${row.tableNumber} requested their bill.`,
      payload: { sessionId: sess.sessionId, billId: row.billId, tableNumber: row.tableNumber },
    },
    'bill:requested',
    db
  );

  emitRealtimeEvent(
    sess.restaurantId,
    { roles: ['MANAGER'], sessionId: sess.sessionId },
    'bill:updated',
    { sessionId: sess.sessionId, billId: row.billId, status: 'PENDING_PAYMENT' }
  );

  res.json({ ok: true, billId: row.billId, status: 'PENDING_PAYMENT' });
});

const feedbackSchema = z.object({
  itemRatings: z
    .array(
      z.object({
        foodItemId: z.number().int().positive(),
        rating: z.number().int().min(1).max(5),
        comment: z.string().trim().max(300).optional(),
      })
    )
    .default([]),
  overallRating: z.number().int().min(1).max(5),
  comment: z.string().trim().max(500).default(''),
  suggestion: z.string().trim().max(500).default(''),
  tipCents: z.number().int().min(0).max(10000000).default(0),
});

customerRouter.post(
  '/reviews',
  requireCustomerSession({ allowClosed: true }),
  (req: AuthenticatedRequest, res) => {
    const parsed = feedbackSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid feedback data' });
      return;
    }

    const sess = req.customerSession!;
    const db = getDb();

    runInTransaction((tx) => {
      const insRev = tx.prepare(
        `INSERT INTO reviews (restaurant_id, session_id, food_item_id, rating, comment, suggestion)
         VALUES (?, ?, ?, ?, ?, ?)`
      );

      // Restaurant-level feedback row
      insRev.run(
        sess.restaurantId,
        sess.sessionId,
        null,
        parsed.data.overallRating,
        parsed.data.comment,
        parsed.data.suggestion
      );

      for (const ir of parsed.data.itemRatings) {
        insRev.run(
          sess.restaurantId,
          sess.sessionId,
          ir.foodItemId,
          ir.rating,
          ir.comment ?? '',
          ''
        );
        tx.prepare(
          `UPDATE food_items
           SET avg_rating = COALESCE((SELECT ROUND(AVG(rating), 2) FROM reviews WHERE food_item_id = ?), 0),
               rating_count = (SELECT COUNT(*) FROM reviews WHERE food_item_id = ?)
           WHERE id = ? AND restaurant_id = ?`
        ).run(ir.foodItemId, ir.foodItemId, ir.foodItemId, sess.restaurantId);
      }

      if (parsed.data.tipCents > 0) {
        const bill = tx
          .prepare('SELECT id, subtotal_cents, discount_cents, tax_cents, status FROM bills WHERE session_id = ?')
          .get(sess.sessionId) as
          | {
              id: number;
              subtotal_cents: number;
              discount_cents: number;
              tax_cents: number;
              status: string;
            }
          | undefined;

        if (bill) {
          tx.prepare(
            `INSERT INTO tips (restaurant_id, session_id, bill_id, amount_cents)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(session_id) DO UPDATE SET amount_cents = excluded.amount_cents`
          ).run(sess.restaurantId, sess.sessionId, bill.id, parsed.data.tipCents);

          if (bill.status !== 'PAID') {
            const newTotal = Math.max(0, bill.subtotal_cents - bill.discount_cents + bill.tax_cents + parsed.data.tipCents);
            tx.prepare(
              "UPDATE bills SET tip_cents = ?, total_cents = ?, updated_at = datetime('now') WHERE id = ?"
            ).run(parsed.data.tipCents, newTotal, bill.id);
          }
        }
      }
    }, db);

    emitRealtimeEvent(
      sess.restaurantId,
      { roles: ['MANAGER', 'WAITER'] },
      'review:submitted',
      { sessionId: sess.sessionId, overallRating: parsed.data.overallRating }
    );

    res.status(201).json({ ok: true, message: 'Thank you for your feedback!' });
  }
);

customerRouter.get('/quizzes', requireCustomerSession({ allowPending: true }), (req: AuthenticatedRequest, res) => {
  const db = getDb();
  const rows = db
    .prepare('SELECT id, question, options_json, correct_index, fun_fact FROM quiz_questions WHERE restaurant_id = ?')
    .all(req.customerSession!.restaurantId) as Array<{
    id: number;
    question: string;
    options_json: string;
    correct_index: number;
    fun_fact: string;
  }>;

  res.json({
    questions: rows.map((r) => ({
      id: r.id,
      question: r.question,
      options: JSON.parse(r.options_json) as string[],
      correctIndex: r.correct_index,
      funFact: r.fun_fact,
    })),
  });
});
