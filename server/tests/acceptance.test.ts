import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { io as ioClient, Socket } from 'socket.io-client';
import { env } from '../src/config/env.js';
import { closeDb, getDb } from '../src/db/connection.js';
import { createApp } from '../src/index.js';
import { initSocketServer } from '../src/realtime/socket.js';
import { sha256Hex } from '../src/services/crypto.js';

const TEST_DB = path.resolve(process.cwd(), './data/test-acceptance.db');

let server: http.Server;
let baseUrl = '';

async function api<T>(
  pathname: string,
  options: RequestInit & { staffToken?: string; customerToken?: string } = {}
): Promise<{ status: number; data: T }> {
  const { staffToken, customerToken, headers, ...rest } = options;
  const h = new Headers(headers);
  if (!h.has('Content-Type') && rest.body) {
    h.set('Content-Type', 'application/json');
  }
  if (staffToken) h.set('Authorization', `Bearer ${staffToken}`);
  if (customerToken) h.set('x-customer-session', customerToken);

  const res = await fetch(`${baseUrl}${pathname}`, { ...rest, headers: h });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

function waitForSocketEvent(socket: Socket, event: string, timeoutMs = 4000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for socket event: ${event}`)), timeoutMs);
    socket.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

before(async () => {
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    const f = `${TEST_DB}${suffix}`;
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
  env.dbPath = TEST_DB;

  const app = createApp();
  server = http.createServer(app);
  initSocketServer(server, '*');
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
});

test('Full 20-step End-to-End Acceptance Flow + Real-Time Sync + Negative Cases', async () => {
  // Staff Logins
  const managerLogin = await api<{ token: string; user: { role: string } }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'manager@res.local', password: 'Password123!' }),
  });
  assert.equal(managerLogin.status, 200);
  assert.equal(managerLogin.data.user.role, 'MANAGER');
  const managerToken = managerLogin.data.token;

  const chefLogin = await api<{ token: string; user: { role: string } }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'chef@res.local', password: 'Password123!' }),
  });
  assert.equal(chefLogin.status, 200);
  const chefToken = chefLogin.data.token;

  const waiterLogin = await api<{ token: string; user: { role: string } }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'waiter@res.local', password: 'Password123!' }),
  });
  assert.equal(waiterLogin.status, 200);
  const waiterToken = waiterLogin.data.token;

  // Negative Test: Unauthorized role access across dashboards
  const chefHitsManager = await api<{ error: string }>('/api/manager/overview', {
    staffToken: chefToken,
  });
  assert.equal(chefHitsManager.status, 403);

  const waiterHitsManager = await api<{ error: string }>('/api/manager/staff', {
    staffToken: waiterToken,
  });
  assert.equal(waiterHitsManager.status, 403);

  const unauthChef = await api<{ error: string }>('/api/chef/orders');
  assert.equal(unauthChef.status, 401);

  // Connect real-time Socket.IO clients for Chef and Waiter
  const chefSocket = ioClient(baseUrl, { auth: { staffToken: chefToken } });
  const waiterSocket = ioClient(baseUrl, { auth: { staffToken: waiterToken } });
  await Promise.all([
    waitForSocketEvent(chefSocket, 'connect'),
    waitForSocketEvent(waiterSocket, 'connect'),
  ]);

  // Step 1: Fetch real signed QR code from Manager QR management & test invalid QR rejection
  const invalidQr = await api<{ error: string }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({
      qrPayload: JSON.stringify({
        v: 1,
        restaurantId: 1,
        tableId: 1,
        qrToken: 'fake-token',
        signature: '0000000000000000000000000000000000000000000000000000000000000000',
      }),
    }),
  });
  assert.equal(invalidQr.status, 400);

  const qrRes = await api<{ tables: Array<{ table_id: number; table_number: string; qrPayload: string }> }>(
    '/api/manager/qr-codes',
    { staffToken: managerToken }
  );
  assert.equal(qrRes.status, 200);
  const table1 = qrRes.data.tables.find((t) => t.table_number === 'T1')!;
  assert.ok(table1.qrPayload);

  // Customer scans valid Table T1 QR code
  const scanRes = await api<{ sessionId: number; status: string; token: string }>(
    '/api/customer/qr/verify',
    {
      method: 'POST',
      body: JSON.stringify({ qrPayload: table1.qrPayload }),
    }
  );
  assert.equal(scanRes.status, 200);
  assert.equal(scanRes.data.status, 'PENDING_VERIFICATION');
  const customerToken = scanRes.data.token;
  const sessionId = scanRes.data.sessionId;

  const customerSocket = ioClient(baseUrl, { auth: { customerToken } });
  await waitForSocketEvent(customerSocket, 'connect');

  // Negative Test: Customer cannot access menu before OTP verification
  const blockedMenu = await api<{ error: string }>('/api/customer/menu', { customerToken });
  assert.equal(blockedMenu.status, 403);

  // Step 2 & 3: Customer requests verification -> Waiter receives request via Socket.IO
  const waiterReqPromise = waitForSocketEvent(waiterSocket, 'session:verification_requested');
  const reqVerif = await api<{ status: string }>('/api/customer/request-verification', {
    method: 'POST',
    customerToken,
  });
  assert.equal(reqVerif.status, 200);
  await waiterReqPromise;

  // Step 4 & 5: Waiter verifies customer presence -> generates OTP
  const custOtpPromise = waitForSocketEvent(customerSocket, 'session:otp_issued');
  const waiterVerify = await api<{ ok: boolean; otp: string }>(`/api/waiter/sessions/${sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  assert.equal(waiterVerify.status, 200);
  assert.match(waiterVerify.data.otp, /^\d{6}$/);
  await custOtpPromise;

  // Negative Test: Wrong OTP rejected
  const wrongOtp = await api<{ error: string }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken,
    body: JSON.stringify({ otp: '000000' === waiterVerify.data.otp ? '111111' : '000000' }),
  });
  assert.equal(wrongOtp.status, 400);

  // Negative Test: Expired OTP rejected (simulate expired row directly, then issue fresh OTP)
  const db = getDb();
  db.prepare("UPDATE otp_verifications SET expires_at = datetime('now', '-10 minutes') WHERE session_id = ?").run(
    sessionId
  );
  const expiredOtpRes = await api<{ error: string }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken,
    body: JSON.stringify({ otp: waiterVerify.data.otp }),
  });
  assert.equal(expiredOtpRes.status, 400);
  assert.match(expiredOtpRes.data.error, /expired/i);

  // Re-issue fresh valid OTP and verify
  const freshWaiterVerify = await api<{ otp: string }>(`/api/waiter/sessions/${sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  const verifyOtpOk = await api<{ verified: boolean }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken,
    body: JSON.stringify({ otp: freshWaiterVerify.data.otp }),
  });
  assert.equal(verifyOtpOk.status, 200);
  assert.equal(verifyOtpOk.data.verified, true);

  // Step 6: Customer accesses menu
  const menuRes = await api<{
    items: Array<{ id: number; name: string; is_available: number; price_cents: number }>;
  }>('/api/customer/menu', { customerToken });
  assert.equal(menuRes.status, 200);
  const availableDish = menuRes.data.items.find((i) => i.is_available === 1)!;
  const unavailableDish = menuRes.data.items.find((i) => i.is_available === 0)!;
  assert.ok(unavailableDish, 'Seed must contain an unavailable dish');

  // Negative Test: Ordering unavailable food item rejected
  const unavailOrder = await api<{ error: string }>('/api/customer/orders', {
    method: 'POST',
    customerToken,
    body: JSON.stringify({
      idempotencyKey: 'unavail-test-001',
      items: [{ foodItemId: unavailableDish.id, quantity: 1 }],
    }),
  });
  assert.equal(unavailOrder.status, 400);
  assert.match(unavailOrder.data.error, /unavailable/i);

  // Step 7 & 8 & 9: Customer submits order -> Chef receives order via Socket.IO
  const chefOrderPromise = waitForSocketEvent(chefSocket, 'order:created');
  const idemKey = 'accept-order-001';
  const placeOrder = await api<{ order: { id: number; status: string; totalCents: number } }>(
    '/api/customer/orders',
    {
      method: 'POST',
      customerToken,
      body: JSON.stringify({
        idempotencyKey: idemKey,
        priority: 'HIGH',
        orderNote: 'Serve hot please',
        items: [{ foodItemId: availableDish.id, quantity: 2, instruction: 'Extra crispy' }],
      }),
    }
  );
  assert.equal(placeOrder.status, 201);
  const orderId = placeOrder.data.order.id;
  await chefOrderPromise;

  // Negative Test: Duplicate order submission with same idempotencyKey prevented
  const dupOrder = await api<{ duplicatePrevented: boolean }>('/api/customer/orders', {
    method: 'POST',
    customerToken,
    body: JSON.stringify({
      idempotencyKey: idemKey,
      items: [{ foodItemId: availableDish.id, quantity: 2 }],
    }),
  });
  assert.equal(dupOrder.status, 200);
  assert.equal(dupOrder.data.duplicatePrevented, true);

  // Step 10: Chef views preparation instructions
  const chefOrders = await api<{
    orders: Array<{ id: number; items: Array<{ instruction: string }>; orderNotes: string[] }>;
  }>('/api/chef/orders', { staffToken: chefToken });
  const targetOrder = chefOrders.data.orders.find((o) => o.id === orderId)!;
  assert.equal(targetOrder.items[0].instruction, 'Extra crispy');
  assert.equal(targetOrder.orderNotes[0], 'Serve hot please');

  // Step 11 & 12: Chef clicks PREPARING -> Customer & Waiter receive updates
  const custPrepPromise = waitForSocketEvent(customerSocket, 'order:updated');
  const waiterPrepPromise = waitForSocketEvent(waiterSocket, 'order:updated');
  const prepRes = await api<{ status: string }>(`/api/chef/orders/${orderId}/status`, {
    method: 'POST',
    staffToken: chefToken,
    body: JSON.stringify({ status: 'PREPARING' }),
  });
  assert.equal(prepRes.status, 200);
  assert.equal(prepRes.data.status, 'PREPARING');
  await Promise.all([custPrepPromise, waiterPrepPromise]);

  // Negative Test: Accidental duplicate status update prevented (409)
  const dupPrep = await api<{ error: string }>(`/api/chef/orders/${orderId}/status`, {
    method: 'POST',
    staffToken: chefToken,
    body: JSON.stringify({ status: 'PREPARING' }),
  });
  assert.equal(dupPrep.status, 409);

  // Step 13 & 14: Chef clicks READY (Completed) -> Waiter receives food-ready notification
  const waiterReadyPromise = waitForSocketEvent(waiterSocket, 'order:ready');
  const readyRes = await api<{ status: string }>(`/api/chef/orders/${orderId}/status`, {
    method: 'POST',
    staffToken: chefToken,
    body: JSON.stringify({ status: 'READY' }),
  });
  assert.equal(readyRes.status, 200);
  await waiterReadyPromise;

  // Step 15: Waiter serves the food
  const custServedPromise = waitForSocketEvent(customerSocket, 'order:updated');
  const serveRes = await api<{ status: string }>(`/api/waiter/orders/${orderId}/serve`, {
    method: 'POST',
    staffToken: waiterToken,
  });
  assert.equal(serveRes.status, 200);
  assert.equal(serveRes.data.status, 'SERVED');
  await custServedPromise;

  // Step 16: Customer requests bill
  const waiterBillReq = waitForSocketEvent(waiterSocket, 'bill:requested');
  const billReq = await api<{ billId: number; status: string }>('/api/customer/bill/request', {
    method: 'POST',
    customerToken,
  });
  assert.equal(billReq.status, 200);
  assert.equal(billReq.data.status, 'PENDING_PAYMENT');
  await waiterBillReq;

  // Negative Test: Unconfigured PhonePe / UPI does NOT simulate success
  const phonePeAttempt = await api<{ code: string; missingCredentials: string[] }>(
    '/api/payments/online/initiate',
    {
      method: 'POST',
      customerToken,
      body: JSON.stringify({
        billId: billReq.data.billId,
        method: 'PHONEPE',
        idempotencyKey: 'phonepe-fail-001',
      }),
    }
  );
  assert.equal(phonePeAttempt.status, 503);
  assert.equal(phonePeAttempt.data.code, 'CREDENTIALS_MISSING');
  assert.ok(phonePeAttempt.data.missingCredentials.includes('PHONEPE_MERCHANT_ID'));

  // Negative Test: Unconfigured Gemini AI does NOT invent trends
  const aiAttempt = await api<{ code: string }>('/api/manager/ai-recommendations', {
    method: 'POST',
    staffToken: managerToken,
  });
  assert.equal(aiAttempt.status, 503);
  assert.equal(aiAttempt.data.code, 'CREDENTIALS_MISSING');

  // Step 17 & 18: Cash payment recorded & verified by Waiter
  const sessionInfo = await api<{ bill: { id: number; total_cents: number } }>(
    '/api/customer/session',
    { customerToken }
  );
  const billId = sessionInfo.data.bill.id;
  const billTotal = sessionInfo.data.bill.total_cents;

  const custPayPromise = waitForSocketEvent(customerSocket, 'payment:verified');
  const cashPay = await api<{ billStatus: string; payment: { status: string } }>('/api/payments/cash', {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({
      billId,
      receivedAmountCents: billTotal,
      idempotencyKey: 'cash-pay-001',
    }),
  });
  assert.equal(cashPay.status, 201);
  assert.equal(cashPay.data.billStatus, 'PAID');
  assert.equal(cashPay.data.payment.status, 'VERIFIED');
  await custPayPromise;

  // Negative Test: Duplicate payment on already-paid bill rejected (409)
  const dupPay = await api<{ error: string }>('/api/payments/cash', {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({
      billId,
      receivedAmountCents: billTotal,
      idempotencyKey: 'cash-pay-002-new-key',
    }),
  });
  assert.equal(dupPay.status, 409);

  // Step 19: Manager views completed transaction & analytics
  const mgrOrders = await api<{ orders: Array<{ id: number; bill_status: string; payment_method: string }> }>(
    `/api/manager/orders?q=${orderId}`,
    { staffToken: managerToken }
  );
  const foundMgrOrder = mgrOrders.data.orders.find((o) => o.id === orderId)!;
  assert.equal(foundMgrOrder.bill_status, 'PAID');
  assert.equal(foundMgrOrder.payment_method, 'CASH');

  // Step 20: Customer submits feedback & ratings
  const feedbackRes = await api<{ ok: boolean }>('/api/customer/reviews', {
    method: 'POST',
    customerToken,
    body: JSON.stringify({
      overallRating: 5,
      comment: 'Wonderful dining experience!',
      suggestion: 'Keep the truffle risotto in stock soon.',
      tipCents: 5000,
      itemRatings: [{ foodItemId: availableDish.id, rating: 5 }],
    }),
  });
  assert.equal(feedbackRes.status, 201);

  const mgrFeedback = await api<{ reviews: Array<{ comment: string }>; tips: Array<{ amount_cents: number }> }>(
    '/api/manager/feedback',
    { staffToken: managerToken }
  );
  assert.ok(mgrFeedback.data.reviews.some((r) => r.comment === 'Wonderful dining experience!'));

  // Negative Test: verify SHA256 helper consistency
  assert.equal(sha256Hex('abc').length, 64);

  chefSocket.disconnect();
  waiterSocket.disconnect();
  customerSocket.disconnect();
});

test('OTP Attempt Lockout, Concurrent Multi-Table Orders, Socket Reconnect, Reservations & Manager Settings', async () => {
  const managerLogin = await api<{ token: string }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'manager@res.local', password: 'Password123!' }),
  });
  const managerToken = managerLogin.data.token;

  const waiterLogin = await api<{ token: string }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'waiter@res.local', password: 'Password123!' }),
  });
  const waiterToken = waiterLogin.data.token;

  const qrRes = await api<{ tables: Array<{ table_id: number; table_number: string; qrPayload: string }> }>(
    '/api/manager/qr-codes',
    { staffToken: managerToken }
  );
  const table2 = qrRes.data.tables.find((t) => t.table_number === 'T2')!;
  const table3 = qrRes.data.tables.find((t) => t.table_number === 'T3')!;

  // 1. OTP 5-attempt lockout test on Table 2
  const scan2 = await api<{ sessionId: number; token: string }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: table2.qrPayload }),
  });
  const token2 = scan2.data.token;
  const otp2Res = await api<{ otp: string }>(`/api/waiter/sessions/${scan2.data.sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  const wrongCode = otp2Res.data.otp === '999999' ? '888888' : '999999';
  for (let i = 0; i < 5; i++) {
    const attempt = await api<{ error: string }>('/api/customer/verify-otp', {
      method: 'POST',
      customerToken: token2,
      body: JSON.stringify({ otp: wrongCode }),
    });
    assert.equal(attempt.status, 400);
  }
  const lockedAttempt = await api<{ error: string }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken: token2,
    body: JSON.stringify({ otp: otp2Res.data.otp }),
  });
  assert.equal(lockedAttempt.status, 429);

  // Re-issue OTP for Table 2 and verify both Table 2 & Table 3
  const freshOtp2 = await api<{ otp: string }>(`/api/waiter/sessions/${scan2.data.sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  assert.equal(
    (
      await api('/api/customer/verify-otp', {
        method: 'POST',
        customerToken: token2,
        body: JSON.stringify({ otp: freshOtp2.data.otp }),
      })
    ).status,
    200
  );

  const scan3 = await api<{ sessionId: number; token: string }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: table3.qrPayload }),
  });
  const token3 = scan3.data.token;
  const otp3 = await api<{ otp: string }>(`/api/waiter/sessions/${scan3.data.sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  assert.equal(
    (
      await api('/api/customer/verify-otp', {
        method: 'POST',
        customerToken: token3,
        body: JSON.stringify({ otp: otp3.data.otp }),
      })
    ).status,
    200
  );

  // 2. Simultaneous orders from Table 2 & Table 3
  const menu2 = await api<{ items: Array<{ id: number; is_available: number }> }>('/api/customer/menu', {
    customerToken: token2,
  });
  const dishId = menu2.data.items.find((i) => i.is_available === 1)!.id;

  const [ord2, ord3] = await Promise.all([
    api<{ order: { id: number } }>('/api/customer/orders', {
      method: 'POST',
      customerToken: token2,
      body: JSON.stringify({
        idempotencyKey: 'sim-t2-001',
        guestName: 'Table2 Guest',
        items: [{ foodItemId: dishId, quantity: 1 }],
      }),
    }),
    api<{ order: { id: number } }>('/api/customer/orders', {
      method: 'POST',
      customerToken: token3,
      body: JSON.stringify({
        idempotencyKey: 'sim-t3-001',
        guestName: 'Table3 Guest',
        items: [{ foodItemId: dishId, quantity: 2 }],
      }),
    }),
  ]);
  assert.equal(ord2.status, 201);
  assert.equal(ord3.status, 201);
  assert.notEqual(ord2.data.order.id, ord3.data.order.id);

  // 3. Socket interruption & authoritative DB reconnect reconciliation
  const cust2Socket = ioClient(baseUrl, { auth: { customerToken: token2 } });
  await waitForSocketEvent(cust2Socket, 'connect');
  cust2Socket.disconnect();
  cust2Socket.connect();
  await waitForSocketEvent(cust2Socket, 'connect');
  const reconciled = await api<{ orders: Array<{ id: number }>; session: { guest_name: string } }>(
    '/api/customer/session',
    { customerToken: token2 }
  );
  assert.equal(reconciled.status, 200);
  assert.equal(reconciled.data.session.guest_name, 'Table2 Guest');
  assert.ok(reconciled.data.orders.some((o) => o.id === ord2.data.order.id));
  cust2Socket.disconnect();

  // 4. Waiter Reservations + Itemized Bill verification
  const newRes = await api<{ id: number }>('/api/waiter/reservations', {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({
      tableId: table2.table_id,
      guestName: 'Meera Dev',
      guestPhone: '+91 98111 22334',
      partySize: 4,
      reservedFor: new Date(Date.now() + 3600000).toISOString(),
    }),
  });
  assert.equal(newRes.status, 201);
  const seatRes = await api<{ status: string }>(`/api/waiter/reservations/${newRes.data.id}`, {
    method: 'PATCH',
    staffToken: waiterToken,
    body: JSON.stringify({ status: 'SEATED' }),
  });
  assert.equal(seatRes.status, 200);
  assert.equal(seatRes.data.status, 'SEATED');

  const waiterDash = await api<{
    bills: Array<{ session_id: number; items: Array<{ quantity: number }> }>;
    reservations: Array<{ id: number; status: string }>;
  }>('/api/waiter/dashboard', { staffToken: waiterToken });
  const t2Bill = waiterDash.data.bills.find((b) => b.session_id === scan2.data.sessionId)!;
  assert.ok(t2Bill.items.length > 0, 'Waiter bill must include itemized order items');
  assert.ok(waiterDash.data.reservations.some((r) => r.id === newRes.data.id && r.status === 'SEATED'));

  // 5. Manager Restaurant Info Update + PhonePe status missing-credentials guard
  const updRest = await api<{ ok: boolean }>('/api/manager/restaurant', {
    method: 'PATCH',
    staffToken: managerToken,
    body: JSON.stringify({
      name: 'Saffron & Ember Flagship',
      address: '42 Indiranagar 100 Feet Road, Bengaluru',
      phone: '+91 80 4123 9800',
      taxRate: 0.05,
    }),
  });
  assert.equal(updRest.status, 200);

  const phonePeStatus = await api<{ code: string }>('/api/payments/phonepe/status/RES_TEST_123');
  assert.equal(phonePeStatus.status, 503);
  assert.equal(phonePeStatus.data.code, 'CREDENTIALS_MISSING');
});

test('Smart Food Combinations, Per-Dish Customization -> Chef & Waiter, AI Guard, UPI QR & PhonePe Callback', async () => {
  const managerLogin = await api<{ token: string }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'manager@res.local', password: 'Password123!' }),
  });
  const managerToken = managerLogin.data.token;

  const chefLogin = await api<{ token: string }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'chef@res.local', password: 'Password123!' }),
  });
  const chefToken = chefLogin.data.token;

  const waiterLogin = await api<{ token: string }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'waiter@res.local', password: 'Password123!' }),
  });
  const waiterToken = waiterLogin.data.token;

  // Verify customer session on Table T4
  const qrRes = await api<{ tables: Array<{ table_id: number; table_number: string; qrPayload: string }> }>(
    '/api/manager/qr-codes',
    { staffToken: managerToken }
  );
  const table4 = qrRes.data.tables.find((t) => t.table_number === 'T4')!;
  const scan4 = await api<{ sessionId: number; token: string }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: table4.qrPayload }),
  });
  const customerToken = scan4.data.token;
  const otp4 = await api<{ otp: string }>(`/api/waiter/sessions/${scan4.data.sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  await api('/api/customer/verify-otp', {
    method: 'POST',
    customerToken,
    body: JSON.stringify({ otp: otp4.data.otp }),
  });

  // 1. Verify Per-Dish Customization Config (savory vs beverage)
  const menuRes = await api<{
    items: Array<{
      id: number;
      name: string;
      category_name: string;
      price_cents: number;
      is_available: number;
      customizationConfig: { spiceLevels: string[]; options: string[] };
    }>;
  }>('/api/customer/menu', { customerToken });
  assert.equal(menuRes.status, 200);

  const biryani = menuRes.data.items.find((i) => i.name.includes('Biryani') && i.is_available === 1)!;
  const beverage = menuRes.data.items.find((i) => i.category_name === 'Beverages' && i.is_available === 1)!;
  const unavailable = menuRes.data.items.find((i) => i.is_available === 0)!;

  assert.deepEqual(biryani.customizationConfig.spiceLevels, ['Mild', 'Medium', 'Spicy', 'Extra Spicy']);
  assert.ok(biryani.customizationConfig.options.includes('Less Oil'));
  assert.ok(biryani.customizationConfig.options.includes('Extra Masala'));
  assert.ok(biryani.customizationConfig.options.includes('No Onion'));
  assert.equal(beverage.customizationConfig.spiceLevels.length, 0);
  assert.ok(!beverage.customizationConfig.options.includes('Extra Masala'));

  // 2. Verify Smart Food Combination Popup calculation & filtering
  const combo1 = await api<{
    suggestedItems: Array<{ id: number; name: string; price_cents: number; is_available: number }>;
    suggestedTotalCents: number;
    combinedTotalCents: number;
  }>('/api/customer/combinations', {
    method: 'POST',
    customerToken,
    body: JSON.stringify({
      primaryFoodItemId: biryani.id,
      cartFoodItemIds: [biryani.id],
    }),
  });
  assert.equal(combo1.status, 200);
  assert.ok(combo1.data.suggestedItems.length >= 2);
  assert.ok(!combo1.data.suggestedItems.some((s) => s.id === unavailable.id));
  assert.ok(!combo1.data.suggestedItems.some((s) => s.id === biryani.id));
  const sumSuggested = combo1.data.suggestedItems.reduce((acc, s) => acc + s.price_cents, 0);
  assert.equal(combo1.data.suggestedTotalCents, sumSuggested);
  assert.equal(combo1.data.combinedTotalCents, biryani.price_cents + sumSuggested);

  // Exclude already-in-cart beverage and ensure it is not suggested again
  const firstSuggested = combo1.data.suggestedItems[0];
  const combo2 = await api<{ suggestedItems: Array<{ id: number }> }>('/api/customer/combinations', {
    method: 'POST',
    customerToken,
    body: JSON.stringify({
      primaryFoodItemId: biryani.id,
      cartFoodItemIds: [biryani.id, firstSuggested.id],
    }),
  });
  assert.ok(!combo2.data.suggestedItems.some((s) => s.id === firstSuggested.id));

  // 3. Verify AI Food Recommendations strict missing-credential behavior
  const aiCust = await api<{ code: string; missingCredentials: string[] }>(
    '/api/customer/ai-recommendations',
    {
      method: 'POST',
      customerToken,
      body: JSON.stringify({
        selectedFoodItemId: biryani.id,
        preferredDiet: 'ALL',
        preferenceNote: 'spicy pairing',
        cartFoodItemIds: [biryani.id],
      }),
    }
  );
  assert.equal(aiCust.status, 503);
  assert.equal(aiCust.data.code, 'CREDENTIALS_MISSING');
  assert.deepEqual(aiCust.data.missingCredentials, ['GEMINI_API_KEY']);

  // 4. Verify structured customization reaches BOTH Chef & Waiter dashboards
  const customInstruction = 'Spice: Extra Spicy | Less Oil, No Onion';
  const ordRes = await api<{ order: { id: number } }>('/api/customer/orders', {
    method: 'POST',
    customerToken,
    body: JSON.stringify({
      idempotencyKey: 'custom-test-001',
      items: [
        { foodItemId: biryani.id, quantity: 1, instruction: customInstruction },
        { foodItemId: beverage.id, quantity: 1, instruction: 'Less Ice' },
      ],
    }),
  });
  assert.equal(ordRes.status, 201);
  const orderId = ordRes.data.order.id;

  const chefOrders = await api<{
    orders: Array<{ id: number; items: Array<{ instruction: string | null }> }>;
  }>('/api/chef/orders', { staffToken: chefToken });
  const chefTarget = chefOrders.data.orders.find((o) => o.id === orderId)!;
  assert.equal(chefTarget.items[0].instruction, customInstruction);

  const waiterDash = await api<{
    recentOrders: Array<{ id: number; items: Array<{ instruction: string | null }> }>;
    bills: Array<{ id: number; session_id: number }>;
  }>('/api/waiter/dashboard', { staffToken: waiterToken });
  const waiterTarget = waiterDash.data.recentOrders.find((o) => o.id === orderId)!;
  assert.equal(waiterTarget.items[0].instruction, customInstruction);

  const t4Bill = waiterDash.data.bills.find((b) => b.session_id === scan4.data.sessionId)!;

  // 5. Verify UPI intent QR generation & PhonePe signed callback verification
  const prevUpi = env.upiVpa;
  const prevMerchant = env.phonePeMerchantId;
  const prevSalt = env.phonePeSaltKey;
  try {
    env.upiVpa = 'saffronember@icici';
    env.upiMerchantName = 'Saffron & Ember';

    const upiRes = await api<{ status: string; upiUri: string; providerRef: string }>(
      '/api/payments/online/initiate',
      {
        method: 'POST',
        customerToken,
        body: JSON.stringify({
          billId: t4Bill.id,
          method: 'UPI',
          idempotencyKey: 'upi-test-001',
        }),
      }
    );
    assert.equal(upiRes.status, 200);
    assert.equal(upiRes.data.status, 'PENDING');
    assert.ok(upiRes.data.upiUri.startsWith('upi://pay?pa=saffronember%40icici'));

    // Test PhonePe signed callback verification against a PENDING PhonePe payment
    env.phonePeMerchantId = 'TESTMERCHANT';
    env.phonePeSaltKey = 'test-salt-secret-key';
    const txnId = `RES_${t4Bill.id}_CB_TEST`;
    getDb()
      .prepare(
        `INSERT INTO payments (bill_id, restaurant_id, idempotency_key, method, amount_cents, status, provider_ref)
         VALUES (?, 1, 'pp-cb-test-001', 'PHONEPE', 1000, 'PENDING', ?)`
      )
      .run(t4Bill.id, txnId);

    const cbPayload = Buffer.from(
      JSON.stringify({ code: 'PAYMENT_SUCCESS', data: { merchantTransactionId: txnId } })
    ).toString('base64');

    const badCb = await api<{ error: string }>('/api/payments/phonepe/callback', {
      method: 'POST',
      headers: { 'x-verify': 'bad-signature' },
      body: JSON.stringify({ response: cbPayload }),
    });
    assert.equal(badCb.status, 401);

    const goodVerify =
      crypto.createHash('sha256').update(`${cbPayload}${env.phonePeSaltKey}`).digest('hex') +
      `###${env.phonePeSaltIndex}`;
    const goodCb = await api<{ ok: boolean }>('/api/payments/phonepe/callback', {
      method: 'POST',
      headers: { 'x-verify': goodVerify },
      body: JSON.stringify({ response: cbPayload }),
    });
    assert.equal(goodCb.status, 200);
    assert.equal(goodCb.data.ok, true);

    const settledBill = getDb()
      .prepare('SELECT status FROM bills WHERE id = ?')
      .get(t4Bill.id) as { status: string };
    assert.equal(settledBill.status, 'PAID');
  } finally {
    env.upiVpa = prevUpi;
    env.phonePeMerchantId = prevMerchant;
    env.phonePeSaltKey = prevSalt;
  }
});

