import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { getDb, runInTransaction } from '../db/connection.js';
import { env, getExternalIntegrationsStatus } from '../config/env.js';
import { AuthenticatedRequest, requireCustomerOrStaffAuth, requireStaffAuth } from '../middleware/auth.js';
import {
  emitRealtimeEvent,
  notifyAndEmit,
  scheduleDisconnectCustomerSessionSockets,
} from '../realtime/socket.js';

export const paymentsRouter = Router();

const cashPaymentSchema = z.object({
  billId: z.number().int().positive(),
  idempotencyKey: z.string().min(8).max(128),
  receivedAmountCents: z.number().int().positive().optional(),
});

paymentsRouter.post(
  '/cash',
  requireStaffAuth('WAITER', 'MANAGER'),
  (req: AuthenticatedRequest, res) => {
    const parsed = cashPaymentSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid cash payment request' });
      return;
    }

    const staff = req.staffUser!;
    const db = getDb();

    // Prevent duplicate payment processing by idempotency key
    const existingPay = db
      .prepare('SELECT id, bill_id, status, amount_cents, provider_ref FROM payments WHERE idempotency_key = ?')
      .get(parsed.data.idempotencyKey) as Record<string, unknown> | undefined;

    if (existingPay) {
      res.json({ duplicatePrevented: true, payment: existingPay });
      return;
    }

    const outcome = runInTransaction((tx) => {
      const bill = tx
        .prepare(
          `SELECT b.id, b.restaurant_id, b.session_id, b.table_id, b.total_cents, b.status, t.table_number
           FROM bills b
           JOIN tables t ON t.id = b.table_id
           WHERE b.id = ? AND b.restaurant_id = ?`
        )
        .get(parsed.data.billId, staff.restaurantId) as
        | {
            id: number;
            restaurant_id: number;
            session_id: number;
            table_id: number;
            total_cents: number;
            status: string;
            table_number: string;
          }
        | undefined;

      if (!bill) {
        return { ok: false as const, code: 404, error: 'Bill not found' };
      }

      if (bill.status === 'PAID') {
        return { ok: false as const, code: 409, error: 'Duplicate payment prevented: Bill is already PAID.' };
      }

      if (bill.total_cents <= 0) {
        return { ok: false as const, code: 400, error: 'Cannot settle a zero-amount bill.' };
      }

      const amount = parsed.data.receivedAmountCents ?? bill.total_cents;
      if (amount < bill.total_cents) {
        return {
          ok: false as const,
          code: 400,
          error: `Received cash (${amount}) is less than bill total (${bill.total_cents}).`,
        };
      }

      const ref = `CASH-${bill.id}-${Date.now()}`;
      const payRes = tx
        .prepare(
          `INSERT INTO payments
           (bill_id, restaurant_id, idempotency_key, method, amount_cents, status, provider_ref, verified_by_user_id, verified_at)
           VALUES (?, ?, ?, 'CASH', ?, 'VERIFIED', ?, ?, datetime('now'))`
        )
        .run(bill.id, staff.restaurantId, parsed.data.idempotencyKey, bill.total_cents, ref, staff.userId);

      tx.prepare("UPDATE bills SET status = 'PAID', updated_at = datetime('now') WHERE id = ?").run(bill.id);
      tx.prepare(
        "UPDATE customer_sessions SET status = 'CLOSED', closed_at = datetime('now') WHERE id = ?"
      ).run(bill.session_id);
      tx.prepare(
        "UPDATE tables SET status = 'AVAILABLE', updated_at = datetime('now') WHERE id = ?"
      ).run(bill.table_id);

      return {
        ok: true as const,
        payment: {
          id: Number(payRes.lastInsertRowid),
          billId: bill.id,
          method: 'CASH',
          amountCents: bill.total_cents,
          status: 'VERIFIED',
          providerRef: ref,
        },
        sessionId: bill.session_id,
        tableId: bill.table_id,
        tableNumber: bill.table_number,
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
        type: 'PAYMENT_VERIFIED',
        title: 'Payment Verified',
        message: `Cash payment for Table ${outcome.tableNumber} has been verified. Thank you for dining with us!`,
        payload: { billId: outcome.payment.billId, status: 'PAID', method: 'CASH' },
      },
      'payment:verified',
      db
    );

    emitRealtimeEvent(
      staff.restaurantId,
      { roles: ['WAITER', 'MANAGER'] },
      'payment:verified',
      {
        billId: outcome.payment.billId,
        tableId: outcome.tableId,
        tableNumber: outcome.tableNumber,
        method: 'CASH',
        amountCents: outcome.payment.amountCents,
      }
    );

    scheduleDisconnectCustomerSessionSockets(outcome.sessionId, 'payment_settled', 100);

    res.status(201).json({ payment: outcome.payment, billStatus: 'PAID' });
  }
);

const onlineInitSchema = z.object({
  billId: z.number().int().positive(),
  method: z.enum(['UPI', 'PHONEPE']),
  idempotencyKey: z.string().min(8).max(128),
});

// Online UPI / PhonePe initiation: requires active verified customer session (or Waiter/Manager) and bill ownership; NEVER fakes success when credentials are missing
paymentsRouter.post(
  '/online/initiate',
  requireCustomerOrStaffAuth({ staffRoles: ['WAITER', 'MANAGER'] }),
  async (req: AuthenticatedRequest, res) => {
    const parsed = onlineInitSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid online payment request' });
      return;
    }

    const db = getDb();
    const bill = db
      .prepare('SELECT id, restaurant_id, session_id, table_id, total_cents, status FROM bills WHERE id = ?')
      .get(parsed.data.billId) as
      | {
          id: number;
          restaurant_id: number;
          session_id: number;
          table_id: number;
          total_cents: number;
          status: string;
        }
      | undefined;

    if (!bill) {
      res.status(404).json({ error: 'Bill not found' });
      return;
    }

    if (req.customerSession) {
      if (
        bill.restaurant_id !== req.customerSession.restaurantId ||
        bill.session_id !== req.customerSession.sessionId ||
        bill.table_id !== req.customerSession.tableId
      ) {
        res.status(403).json({ error: 'Forbidden: bill does not belong to your active table session.' });
        return;
      }
    } else if (req.staffUser) {
      if (bill.restaurant_id !== req.staffUser.restaurantId) {
        res.status(403).json({ error: 'Forbidden: bill belongs to another restaurant.' });
        return;
      }
    }

    const existingPay = db
      .prepare('SELECT bill_id FROM payments WHERE idempotency_key = ?')
      .get(parsed.data.idempotencyKey) as { bill_id: number } | undefined;
    if (existingPay && existingPay.bill_id !== bill.id) {
      res.status(409).json({ error: 'Idempotency key is already associated with another payment.' });
      return;
    }

    if (bill.status === 'PAID') {
      res.status(409).json({ error: 'Duplicate payment prevented: Bill is already PAID.' });
      return;
    }

    const integrations = getExternalIntegrationsStatus();

  if (parsed.data.method === 'PHONEPE' && !integrations.phonePe.configured) {
    res.status(503).json({
      error: 'PhonePe payment gateway credentials are not configured on the server.',
      code: 'CREDENTIALS_MISSING',
      method: 'PHONEPE',
      missingCredentials: integrations.phonePe.missing,
      note: 'Online payment was not simulated. Configure PHONEPE_MERCHANT_ID and PHONEPE_SALT_KEY in server/.env or settle via verified Cash at the table.',
    });
    return;
  }

  if (parsed.data.method === 'UPI' && !integrations.upi.configured) {
    res.status(503).json({
      error: 'UPI merchant VPA is not configured on the server.',
      code: 'CREDENTIALS_MISSING',
      method: 'UPI',
      missingCredentials: integrations.upi.missing,
      note: 'UPI payment was not simulated. Configure UPI_VPA in server/.env or settle via verified Cash at the table.',
    });
    return;
  }

  // Real PhonePe PG Pay API v1 structure when credentials ARE configured
  if (parsed.data.method === 'PHONEPE') {
    const merchantTransactionId = `RES_${bill.id}_${Date.now()}`;
    const payload = {
      merchantId: env.phonePeMerchantId,
      merchantTransactionId,
      merchantUserId: `SESS_${bill.session_id}`,
      amount: bill.total_cents,
      redirectUrl: `${env.clientOrigin}/customer?paymentRef=${merchantTransactionId}`,
      redirectMode: 'REDIRECT',
      callbackUrl: `${env.clientOrigin}/api/payments/phonepe/callback`,
      paymentInstrument: { type: 'PAY_PAGE' },
    };

    const base64Payload = Buffer.from(JSON.stringify(payload)).toString('base64');
    const checksum =
      crypto
        .createHash('sha256')
        .update(`${base64Payload}/pg/v1/pay${env.phonePeSaltKey}`)
        .digest('hex') + `###${env.phonePeSaltIndex}`;

    const endpoint =
      env.phonePeEnv === 'PRODUCTION'
        ? 'https://api.phonepe.com/apis/hermes/pg/v1/pay'
        : 'https://api-preprod.phonepe.com/apis/pg-sandbox/pg/v1/pay';

    try {
      const apiRes = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-VERIFY': checksum,
        },
        body: JSON.stringify({ request: base64Payload }),
      });
      const json = (await apiRes.json()) as {
        success?: boolean;
        message?: string;
        data?: { instrumentResponse?: { redirectInfo?: { url?: string } } };
      };

      if (!apiRes.ok || !json.success) {
        db.prepare(
          `INSERT INTO payments (bill_id, restaurant_id, idempotency_key, method, amount_cents, status, provider_ref, error_message)
           VALUES (?, ?, ?, 'PHONEPE', ?, 'FAILED', ?, ?)`
        ).run(
          bill.id,
          bill.restaurant_id,
          parsed.data.idempotencyKey,
          bill.total_cents,
          merchantTransactionId,
          json.message ?? 'PhonePe initiation failed'
        );
        res.status(502).json({
          error: json.message ?? 'PhonePe gateway rejected payment initiation',
        });
        return;
      }

      db.prepare(
        `INSERT INTO payments (bill_id, restaurant_id, idempotency_key, method, amount_cents, status, provider_ref)
         VALUES (?, ?, ?, 'PHONEPE', ?, 'PENDING', ?)`
      ).run(bill.id, bill.restaurant_id, parsed.data.idempotencyKey, bill.total_cents, merchantTransactionId);

      res.json({
        status: 'PENDING',
        merchantTransactionId,
        redirectUrl: json.data?.instrumentResponse?.redirectInfo?.url,
      });
      return;
    } catch (err) {
      res.status(502).json({
        error: `Failed to reach PhonePe gateway: ${err instanceof Error ? err.message : 'Network error'}`,
      });
      return;
    }
  }

  // Real UPI intent URI generation (requires manual/webhook verification; never auto-verified)
  const upiRef = `UPI_${bill.id}_${Date.now()}`;
  const upiUri = `upi://pay?pa=${encodeURIComponent(env.upiVpa)}&pn=${encodeURIComponent(
    env.upiMerchantName || 'Restaurant'
  )}&am=${(bill.total_cents / 100).toFixed(2)}&cu=INR&tr=${encodeURIComponent(upiRef)}`;

  db.prepare(
    `INSERT OR IGNORE INTO payments (bill_id, restaurant_id, idempotency_key, method, amount_cents, status, provider_ref)
     VALUES (?, ?, ?, 'UPI', ?, 'PENDING', ?)`
  ).run(bill.id, bill.restaurant_id, parsed.data.idempotencyKey, bill.total_cents, upiRef);

      res.json({
        status: 'PENDING',
        providerRef: upiRef,
        upiUri,
        message: 'UPI payment initiated. Payment remains PENDING until verified by gateway callback or staff.',
      });
    }
);

paymentsRouter.post('/phonepe/callback', (req, res) => {
  const integrations = getExternalIntegrationsStatus();
  if (!integrations.phonePe.configured) {
    res.status(503).json({
      error: 'PhonePe credentials are not configured.',
      code: 'CREDENTIALS_MISSING',
      missingCredentials: integrations.phonePe.missing,
    });
    return;
  }

  const base64Response = typeof req.body?.response === 'string' ? req.body.response : '';
  const xVerify = typeof req.headers['x-verify'] === 'string' ? req.headers['x-verify'] : '';
  if (!base64Response || !xVerify) {
    res.status(400).json({ error: 'Missing PhonePe callback payload or X-VERIFY signature' });
    return;
  }

  const expectedChecksum =
    crypto
      .createHash('sha256')
      .update(`${base64Response}${env.phonePeSaltKey}`)
      .digest('hex') + `###${env.phonePeSaltIndex}`;

  if (xVerify !== expectedChecksum) {
    res.status(401).json({ error: 'Invalid PhonePe X-VERIFY signature' });
    return;
  }

  let decoded: {
    code?: string;
    data?: { merchantTransactionId?: string; transactionId?: string; amount?: number };
  };
  try {
    decoded = JSON.parse(Buffer.from(base64Response, 'base64').toString('utf8'));
  } catch {
    res.status(400).json({ error: 'Malformed base64 response' });
    return;
  }

  const merchantTxnId = decoded.data?.merchantTransactionId;
  if (!merchantTxnId) {
    res.status(400).json({ error: 'Missing merchantTransactionId' });
    return;
  }

  const db = getDb();
  const isSuccess = decoded.code === 'PAYMENT_SUCCESS';

  const result = runInTransaction((tx) => {
    const payRow = tx
      .prepare('SELECT id, bill_id, restaurant_id, status FROM payments WHERE provider_ref = ?')
      .get(merchantTxnId) as
      | { id: number; bill_id: number; restaurant_id: number; status: string }
      | undefined;

    if (!payRow) {
      return { found: false as const };
    }
    if (payRow.status === 'VERIFIED') {
      return { found: true as const, alreadyVerified: true as const };
    }

    if (!isSuccess) {
      tx.prepare("UPDATE payments SET status = 'FAILED', error_message = ? WHERE id = ?").run(
        decoded.code ?? 'PAYMENT_FAILED',
        payRow.id
      );
      return { found: true as const, verified: false as const };
    }

    const bill = tx
      .prepare(
        `SELECT b.id, b.session_id, b.table_id, t.table_number
         FROM bills b JOIN tables t ON t.id = b.table_id
         WHERE b.id = ?`
      )
      .get(payRow.bill_id) as { id: number; session_id: number; table_id: number; table_number: string };

    tx.prepare(
      "UPDATE payments SET status = 'VERIFIED', verified_at = datetime('now') WHERE id = ?"
    ).run(payRow.id);
    tx.prepare("UPDATE bills SET status = 'PAID', updated_at = datetime('now') WHERE id = ?").run(bill.id);
    tx.prepare("UPDATE customer_sessions SET status = 'CLOSED', closed_at = datetime('now') WHERE id = ?").run(
      bill.session_id
    );
    tx.prepare("UPDATE tables SET status = 'AVAILABLE', updated_at = datetime('now') WHERE id = ?").run(
      bill.table_id
    );

    return {
      found: true as const,
      verified: true as const,
      restaurantId: payRow.restaurant_id,
      sessionId: bill.session_id,
      billId: bill.id,
      tableId: bill.table_id,
      tableNumber: bill.table_number,
    };
  }, db);

  if (!result.found) {
    res.status(404).json({ error: 'Payment reference not found' });
    return;
  }

  if ('verified' in result && result.verified) {
    notifyAndEmit(
      {
        restaurantId: result.restaurantId,
        targetRole: 'CUSTOMER',
        targetSessionId: result.sessionId,
        type: 'PAYMENT_VERIFIED',
        title: 'PhonePe Payment Verified',
        message: `PhonePe payment for Table ${result.tableNumber} confirmed.`,
        payload: { billId: result.billId, status: 'PAID', method: 'PHONEPE' },
      },
      'payment:verified',
      db
    );
    emitRealtimeEvent(result.restaurantId, { roles: ['WAITER', 'MANAGER'] }, 'payment:verified', {
      billId: result.billId,
      tableId: result.tableId,
      tableNumber: result.tableNumber,
      method: 'PHONEPE',
    });
    scheduleDisconnectCustomerSessionSockets(result.sessionId, 'payment_settled', 100);
  }

  res.json({ ok: true });
});

paymentsRouter.get(
  '/phonepe/status/:merchantTransactionId',
  requireCustomerOrStaffAuth({
    customerOptions: { allowClosed: true },
    staffRoles: ['WAITER', 'MANAGER'],
  }),
  async (req: AuthenticatedRequest, res) => {
    const rawTxnId = req.params.merchantTransactionId;
    const txnId = typeof rawTxnId === 'string' ? rawTxnId.trim() : '';
    if (!/^[A-Za-z0-9_-]{3,128}$/.test(txnId)) {
      res.status(400).json({ error: 'Invalid merchant transaction ID format.' });
      return;
    }

    const db = getDb();
    const payRow = db
      .prepare(
        `SELECT p.id, p.bill_id, p.restaurant_id, p.method, p.status,
                b.session_id, b.table_id
         FROM payments p
         JOIN bills b ON b.id = p.bill_id
         WHERE p.provider_ref = ?`
      )
      .get(txnId) as
      | {
          id: number;
          bill_id: number;
          restaurant_id: number;
          method: string;
          status: string;
          session_id: number;
          table_id: number;
        }
      | undefined;

    if (!payRow) {
      res.status(404).json({ error: 'Payment transaction not found.' });
      return;
    }

    if (req.customerSession) {
      if (
        payRow.restaurant_id !== req.customerSession.restaurantId ||
        payRow.session_id !== req.customerSession.sessionId ||
        payRow.table_id !== req.customerSession.tableId
      ) {
        res.status(403).json({ error: 'Forbidden: payment transaction does not belong to your table session.' });
        return;
      }
    } else if (req.staffUser) {
      if (payRow.restaurant_id !== req.staffUser.restaurantId) {
        res.status(403).json({ error: 'Forbidden: payment transaction belongs to another restaurant.' });
        return;
      }
    }

    if (payRow.method !== 'PHONEPE') {
      res.status(400).json({ error: 'Requested transaction is not a PhonePe payment.' });
      return;
    }

    const integrations = getExternalIntegrationsStatus();
    if (!integrations.phonePe.configured) {
      res.status(503).json({
        error: 'PhonePe payment gateway credentials are not configured.',
        code: 'CREDENTIALS_MISSING',
        missingCredentials: integrations.phonePe.missing,
      });
      return;
    }

    const pathStr = `/pg/v1/status/${env.phonePeMerchantId}/${txnId}`;
    const xVerify =
      crypto
        .createHash('sha256')
        .update(`${pathStr}${env.phonePeSaltKey}`)
        .digest('hex') + `###${env.phonePeSaltIndex}`;

    const host =
      env.phonePeEnv === 'PRODUCTION'
        ? 'https://api.phonepe.com/apis/hermes'
        : 'https://api-preprod.phonepe.com/apis/pg-sandbox';

    try {
      const apiRes = await fetch(`${host}${pathStr}`, {
        headers: {
          'Content-Type': 'application/json',
          'X-VERIFY': xVerify,
          'X-MERCHANT-ID': env.phonePeMerchantId,
        },
      });
      const json = (await apiRes.json()) as { success?: boolean; code?: string };
      res.status(apiRes.ok ? 200 : 502).json(json);
    } catch (err) {
      res.status(502).json({
        error: `Failed to verify PhonePe status: ${err instanceof Error ? err.message : 'Network error'}`,
      });
    }
  }
);

paymentsRouter.get('/status', (_req, res) => {
  res.json({ integrations: getExternalIntegrationsStatus() });
});
