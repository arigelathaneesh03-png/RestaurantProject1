import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { io as ioClient, Socket } from 'socket.io-client';
import { env, validateProductionSecrets } from '../src/config/env.js';
import { closeDb, getDb } from '../src/db/connection.js';
import { createApp } from '../src/index.js';
import { initSocketServer } from '../src/realtime/socket.js';
import {
  buildQrString,
  hashPassword,
  sha256Hex,
  signCustomerSessionJwt,
  signQrPayload,
} from '../src/services/crypto.js';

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
  let customerToken = scanRes.data.token;
  const sessionId = scanRes.data.sessionId;

  let customerSocket = ioClient(baseUrl, { auth: { customerToken } });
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
  const verifyOtpOk = await api<{ verified: boolean; token: string }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken,
    body: JSON.stringify({ otp: freshWaiterVerify.data.otp }),
  });
  assert.equal(verifyOtpOk.status, 200);
  assert.equal(verifyOtpOk.data.verified, true);
  assert.ok(verifyOtpOk.data.token && verifyOtpOk.data.token !== customerToken);
  customerToken = verifyOtpOk.data.token;

  customerSocket.disconnect();
  customerSocket = ioClient(baseUrl, { auth: { customerToken } });
  await waitForSocketEvent(customerSocket, 'connect');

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
  let token2 = scan2.data.token;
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
  const verify2Res = await api<{ verified: boolean; token: string }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken: token2,
    body: JSON.stringify({ otp: freshOtp2.data.otp }),
  });
  assert.equal(verify2Res.status, 200);
  token2 = verify2Res.data.token;

  const scan3 = await api<{ sessionId: number; token: string }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: table3.qrPayload }),
  });
  let token3 = scan3.data.token;
  const otp3 = await api<{ otp: string }>(`/api/waiter/sessions/${scan3.data.sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  const verify3Res = await api<{ verified: boolean; token: string }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken: token3,
    body: JSON.stringify({ otp: otp3.data.otp }),
  });
  assert.equal(verify3Res.status, 200);
  token3 = verify3Res.data.token;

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

  const unauthPhonePeStatus = await api<{ error: string }>('/api/payments/phonepe/status/RES_TEST_123');
  assert.equal(unauthPhonePeStatus.status, 401);

  const ownedTxnId = `RES_${t2Bill.id}_STATUS_GUARD`;
  getDb()
    .prepare(
      `INSERT INTO payments (bill_id, restaurant_id, idempotency_key, method, amount_cents, status, provider_ref)
       VALUES (?, 1, 'pp-status-guard-001', 'PHONEPE', 1000, 'PENDING', ?)`
    )
    .run(t2Bill.id, ownedTxnId);

  const phonePeStatus = await api<{ code: string }>(`/api/payments/phonepe/status/${ownedTxnId}`, {
    customerToken: token2,
  });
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
  let customerToken = scan4.data.token;
  const otp4 = await api<{ otp: string }>(`/api/waiter/sessions/${scan4.data.sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  const verify4Res = await api<{ verified: boolean; token: string }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken,
    body: JSON.stringify({ otp: otp4.data.otp }),
  });
  assert.equal(verify4Res.status, 200);
  customerToken = verify4Res.data.token;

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

test('Phase 1 Security Remediation: Payment Endpoint Authorization & Production Secret Validation', async () => {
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

  // Set up two verified customer sessions on Table T5 and Table T6 in Restaurant 1
  const qrRes = await api<{ tables: Array<{ table_id: number; table_number: string; qrPayload: string }> }>(
    '/api/manager/qr-codes',
    { staffToken: managerToken }
  );
  const table5 = qrRes.data.tables.find((t) => t.table_number === 'T5')!;
  const table6 = qrRes.data.tables.find((t) => t.table_number === 'T6')!;

  const scan5 = await api<{ sessionId: number; token: string }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: table5.qrPayload }),
  });
  let token5 = scan5.data.token;

  // Pending (unverified OTP) customer cannot initiate online payment
  const db = getDb();
  const pendingDummyBillId = 1;
  const pendingInitAttempt = await api<{ error: string }>('/api/payments/online/initiate', {
    method: 'POST',
    customerToken: token5,
    body: JSON.stringify({
      billId: pendingDummyBillId,
      method: 'UPI',
      idempotencyKey: 'pending-init-attempt-001',
    }),
  });
  assert.equal(pendingInitAttempt.status, 403);

  const otp5 = await api<{ otp: string }>(`/api/waiter/sessions/${scan5.data.sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  const verify5Res = await api<{ verified: boolean; token: string }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken: token5,
    body: JSON.stringify({ otp: otp5.data.otp }),
  });
  assert.equal(verify5Res.status, 200);
  token5 = verify5Res.data.token;

  const scan6 = await api<{ sessionId: number; token: string }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: table6.qrPayload }),
  });
  let token6 = scan6.data.token;
  const otp6 = await api<{ otp: string }>(`/api/waiter/sessions/${scan6.data.sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  const verify6Res = await api<{ verified: boolean; token: string }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken: token6,
    body: JSON.stringify({ otp: otp6.data.otp }),
  });
  assert.equal(verify6Res.status, 200);
  token6 = verify6Res.data.token;

  const menu5 = await api<{ items: Array<{ id: number; is_available: number }> }>('/api/customer/menu', {
    customerToken: token5,
  });
  const dishId = menu5.data.items.find((i) => i.is_available === 1)!.id;

  await api('/api/customer/orders', {
    method: 'POST',
    customerToken: token5,
    body: JSON.stringify({
      idempotencyKey: 'sec-ord-t5-001',
      items: [{ foodItemId: dishId, quantity: 1 }],
    }),
  });
  await api('/api/customer/orders', {
    method: 'POST',
    customerToken: token6,
    body: JSON.stringify({
      idempotencyKey: 'sec-ord-t6-001',
      items: [{ foodItemId: dishId, quantity: 1 }],
    }),
  });

  const sess5 = await api<{ bill: { id: number; total_cents: number } }>('/api/customer/session', {
    customerToken: token5,
  });
  const sess6 = await api<{ bill: { id: number; total_cents: number } }>('/api/customer/session', {
    customerToken: token6,
  });
  const bill5Id = sess5.data.bill.id;
  const bill6Id = sess6.data.bill.id;

  // Insert PhonePe payment records for T5 and T6 to test status ownership
  const txn5 = `RES_${bill5Id}_SEC_T5`;
  const txn6 = `RES_${bill6Id}_SEC_T6`;
  db.prepare(
    `INSERT INTO payments (bill_id, restaurant_id, idempotency_key, method, amount_cents, status, provider_ref)
     VALUES (?, 1, 'sec-pp-t5-001', 'PHONEPE', ?, 'PENDING', ?)`
  ).run(bill5Id, sess5.data.bill.total_cents, txn5);
  db.prepare(
    `INSERT INTO payments (bill_id, restaurant_id, idempotency_key, method, amount_cents, status, provider_ref)
     VALUES (?, 1, 'sec-pp-t6-001', 'PHONEPE', ?, 'PENDING', ?)`
  ).run(bill6Id, sess6.data.bill.total_cents, txn6);

  // Set up Restaurant 2 with its own table, verified customer session, bill, and payment
  const rest2Res = db
    .prepare(
      `INSERT INTO restaurants (name, slug, address, phone, currency, tax_rate)
       VALUES ('Coastal Spice', 'coastal-spice', '10 Beach Rd', '+91 80 9999 0000', 'INR', 0.05)`
    )
    .run();
  const rest2Id = Number(rest2Res.lastInsertRowid);
  const tbl2Res = db
    .prepare("INSERT INTO tables (restaurant_id, table_number, capacity, status) VALUES (?, 'R2-T1', 4, 'OCCUPIED')")
    .run(rest2Id);
  const rest2TableId = Number(tbl2Res.lastInsertRowid);
  const qr2Tok = `qr_${rest2Id}_r2t1_${crypto.randomBytes(4).toString('hex')}`;
  const qr2Sig = signQrPayload(rest2Id, rest2TableId, qr2Tok);
  // Ensure helper import is valid even if qr payload isn't scanned directly
  assert.ok(buildQrString(rest2Id, rest2TableId, qr2Tok, qr2Sig).includes(qr2Tok));
  const qr2Res = db
    .prepare('INSERT INTO qr_codes (restaurant_id, table_id, qr_token, signature, is_active) VALUES (?, ?, ?, ?, 1)')
    .run(rest2Id, rest2TableId, qr2Tok, qr2Sig);
  const rest2SessRes = db
    .prepare(
      `INSERT INTO customer_sessions (restaurant_id, table_id, qr_code_id, guest_name, status)
       VALUES (?, ?, ?, 'R2 Guest', 'VERIFIED')`
    )
    .run(rest2Id, rest2TableId, Number(qr2Res.lastInsertRowid));
  const rest2SessionId = Number(rest2SessRes.lastInsertRowid);
  const rest2Token = signCustomerSessionJwt({
    sessionId: rest2SessionId,
    restaurantId: rest2Id,
    tableId: rest2TableId,
    role: 'CUSTOMER',
  });
  db.prepare('UPDATE customer_sessions SET session_token_hash = ? WHERE id = ?').run(
    sha256Hex(rest2Token),
    rest2SessionId
  );
  const rest2BillRes = db
    .prepare(
      `INSERT INTO bills (restaurant_id, session_id, table_id, subtotal_cents, discount_cents, tax_cents, tip_cents, total_cents, status)
       VALUES (?, ?, ?, 50000, 0, 2500, 0, 52500, 'PENDING_PAYMENT')`
    )
    .run(rest2Id, rest2SessionId, rest2TableId);
  const rest2BillId = Number(rest2BillRes.lastInsertRowid);
  const rest2Txn = `RES_${rest2BillId}_SEC_R2`;
  db.prepare(
    `INSERT INTO payments (bill_id, restaurant_id, idempotency_key, method, amount_cents, status, provider_ref)
     VALUES (?, ?, 'sec-pp-r2-001', 'PHONEPE', 52500, 'PENDING', ?)`
  ).run(rest2BillId, rest2Id, rest2Txn);

  // Also ensure a staff user exists in Restaurant 2 for cash payment baseline check (waiter of rest1 cannot touch rest2)
  const waiterRoleId = (db.prepare("SELECT id FROM roles WHERE name = 'WAITER'").get() as { id: number }).id;
  db.prepare(
    "INSERT INTO users (restaurant_id, role_id, email, password_hash, is_active) VALUES (?, ?, 'r2waiter@res.local', ?, 1)"
  ).run(rest2Id, waiterRoleId, hashPassword('Password123!'));

  const prevUpi = env.upiVpa;
  try {
    env.upiVpa = 'saffronember@icici';

    // 1. Unauthorized payment initiation -> 401
    const unauthInit = await api<{ error: string }>('/api/payments/online/initiate', {
      method: 'POST',
      body: JSON.stringify({
        billId: bill5Id,
        method: 'UPI',
        idempotencyKey: 'unauth-init-001',
      }),
    });
    assert.equal(unauthInit.status, 401);

    // 2. Chef role cannot initiate payment or check PhonePe status -> 403
    const chefInit = await api<{ error: string }>('/api/payments/online/initiate', {
      method: 'POST',
      staffToken: chefToken,
      body: JSON.stringify({
        billId: bill5Id,
        method: 'UPI',
        idempotencyKey: 'chef-init-001',
      }),
    });
    assert.equal(chefInit.status, 403);

    const chefStatus = await api<{ error: string }>(`/api/payments/phonepe/status/${txn5}`, {
      staffToken: chefToken,
    });
    assert.equal(chefStatus.status, 403);

    // 3. Cross-table payment access -> 403
    const crossTableInit = await api<{ error: string }>('/api/payments/online/initiate', {
      method: 'POST',
      customerToken: token5,
      body: JSON.stringify({
        billId: bill6Id,
        method: 'UPI',
        idempotencyKey: 'cross-table-init-001',
      }),
    });
    assert.equal(crossTableInit.status, 403);

    const crossTableStatus = await api<{ error: string }>(`/api/payments/phonepe/status/${txn6}`, {
      customerToken: token5,
    });
    assert.equal(crossTableStatus.status, 403);

    // 4. Cross-restaurant payment access (customer & staff) -> 403
    const crossRestCustInit = await api<{ error: string }>('/api/payments/online/initiate', {
      method: 'POST',
      customerToken: token5,
      body: JSON.stringify({
        billId: rest2BillId,
        method: 'UPI',
        idempotencyKey: 'cross-rest-cust-init-001',
      }),
    });
    assert.equal(crossRestCustInit.status, 403);

    const crossRestStaffInit = await api<{ error: string }>('/api/payments/online/initiate', {
      method: 'POST',
      staffToken: waiterToken,
      body: JSON.stringify({
        billId: rest2BillId,
        method: 'UPI',
        idempotencyKey: 'cross-rest-staff-init-001',
      }),
    });
    assert.equal(crossRestStaffInit.status, 403);

    const crossRestCustStatus = await api<{ error: string }>(`/api/payments/phonepe/status/${rest2Txn}`, {
      customerToken: token5,
    });
    assert.equal(crossRestCustStatus.status, 403);

    const crossRestStaffStatus = await api<{ error: string }>(`/api/payments/phonepe/status/${rest2Txn}`, {
      staffToken: waiterToken,
    });
    assert.equal(crossRestStaffStatus.status, 403);

    // 5. Authenticated customer initiation on own bill succeeds & PhonePe status ownership passes (returns 503 missing PhonePe creds rather than 401/403)
    const ownInit5 = await api<{ status: string; upiUri: string }>('/api/payments/online/initiate', {
      method: 'POST',
      customerToken: token5,
      body: JSON.stringify({
        billId: bill5Id,
        method: 'UPI',
        idempotencyKey: 'own-init-t5-001',
      }),
    });
    assert.equal(ownInit5.status, 200);
    assert.equal(ownInit5.data.status, 'PENDING');

    const ownStatus5 = await api<{ code: string }>(`/api/payments/phonepe/status/${txn5}`, {
      customerToken: token5,
    });
    assert.equal(ownStatus5.status, 503);
    assert.equal(ownStatus5.data.code, 'CREDENTIALS_MISSING');

    const unknownStatus = await api<{ error: string }>('/api/payments/phonepe/status/RES_NONEXISTENT_999', {
      customerToken: token5,
    });
    assert.equal(unknownStatus.status, 404);

    // Ensure no unauthorized payment rows were created on bill6 or rest2Bill
    const rest2PaymentCount = db
      .prepare('SELECT COUNT(*) AS cnt FROM payments WHERE bill_id = ?')
      .get(rest2BillId) as { cnt: number };
    assert.equal(rest2PaymentCount.cnt, 1);

    // 6. Cash payment functionality still works for Table 5 (and Waiter 1 cannot settle Restaurant 2 bill)
    const crossRestCash = await api<{ error: string }>('/api/payments/cash', {
      method: 'POST',
      staffToken: waiterToken,
      body: JSON.stringify({
        billId: rest2BillId,
        receivedAmountCents: 52500,
        idempotencyKey: 'cross-rest-cash-001',
      }),
    });
    assert.equal(crossRestCash.status, 404);

    const validCash5 = await api<{ billStatus: string }>('/api/payments/cash', {
      method: 'POST',
      staffToken: waiterToken,
      body: JSON.stringify({
        billId: bill5Id,
        receivedAmountCents: sess5.data.bill.total_cents,
        idempotencyKey: 'sec-cash-t5-001',
      }),
    });
    assert.equal(validCash5.status, 201);
    assert.equal(validCash5.data.billStatus, 'PAID');

    // Even after cash payment closes session 5, owner customer token can check their own PhonePe status (allowClosed: true) while non-owner still gets 403
    const postCloseOwnerStatus = await api<{ code: string }>(`/api/payments/phonepe/status/${txn5}`, {
      customerToken: token5,
    });
    assert.equal(postCloseOwnerStatus.status, 503);
  } finally {
    env.upiVpa = prevUpi;
  }

  // 7. Production cryptographic secret validation (unit + real compiled server startup)
  const strongSecret = 'prod-super-strong-unique-secret-value-alpha-01';
  const strongQrSecret = 'prod-super-strong-unique-qr-hmac-secret-beta-02';
  const strongCustSecret = 'prod-super-strong-unique-cust-sess-secret-gamma-03';

  assert.throws(
    () =>
      validateProductionSecrets({
        NODE_ENV: 'production',
        QR_HMAC_SECRET: strongQrSecret,
        CUSTOMER_SESSION_SECRET: strongCustSecret,
      }),
    (err: unknown) =>
      err instanceof Error &&
      err.message.includes('JWT_SECRET') &&
      !err.message.includes(strongQrSecret) &&
      !err.message.includes(strongCustSecret)
  );

  assert.throws(
    () =>
      validateProductionSecrets({
        NODE_ENV: 'production',
        JWT_SECRET: 'res-dev-jwt-secret-change-in-production',
        QR_HMAC_SECRET: strongQrSecret,
        CUSTOMER_SESSION_SECRET: strongCustSecret,
      }),
    (err: unknown) =>
      err instanceof Error &&
      err.message.includes('JWT_SECRET') &&
      !err.message.includes('res-dev-jwt-secret-change-in-production')
  );

  assert.doesNotThrow(() =>
    validateProductionSecrets({
      NODE_ENV: 'production',
      JWT_SECRET: strongSecret,
      QR_HMAC_SECRET: strongQrSecret,
      CUSTOMER_SESSION_SECRET: strongCustSecret,
    })
  );

  // Build check & real child-process startup tests using dist/index.js
  const distEntry = path.resolve(process.cwd(), 'dist/index.js');
  assert.ok(fs.existsSync(distEntry), 'dist/index.js must be built before running acceptance tests');

  const missingSecretsProc = spawnSync(process.execPath, [distEntry], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      DB_PATH: TEST_DB,
    },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.notEqual(missingSecretsProc.status, 0);
  assert.match(missingSecretsProc.stderr, /JWT_SECRET/);
  assert.match(missingSecretsProc.stderr, /QR_HMAC_SECRET/);
  assert.match(missingSecretsProc.stderr, /CUSTOMER_SESSION_SECRET/);

  const fallbackSecretProc = spawnSync(process.execPath, [distEntry], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      JWT_SECRET: 'res-dev-jwt-secret-change-in-production',
      QR_HMAC_SECRET: strongQrSecret,
      CUSTOMER_SESSION_SECRET: strongCustSecret,
      DB_PATH: TEST_DB,
    },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.notEqual(fallbackSecretProc.status, 0);
  assert.match(fallbackSecretProc.stderr, /JWT_SECRET/);
  assert.ok(!fallbackSecretProc.stderr.includes('res-dev-jwt-secret-change-in-production'));
  assert.ok(!fallbackSecretProc.stderr.includes(strongQrSecret));

  // Find a free port and boot real production server with valid secrets
  const probeServer = http.createServer();
  const freePort = await new Promise<number>((resolve) => {
    probeServer.listen(0, '127.0.0.1', () => {
      const addr = probeServer.address() as { port: number };
      probeServer.close(() => resolve(addr.port));
    });
  });

  const prodBootDb = path.resolve(process.cwd(), './data/test-prod-boot.db');
  for (const suffix of ['', '-wal', '-shm']) {
    const f = `${prodBootDb}${suffix}`;
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }

  const validProc = spawn(process.execPath, [distEntry], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      PORT: String(freePort),
      CLIENT_ORIGIN: 'https://example-frontend.vercel.app',
      DB_PATH: prodBootDb,
      JWT_SECRET: strongSecret,
      QR_HMAC_SECRET: strongQrSecret,
      CUSTOMER_SESSION_SECRET: strongCustSecret,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutLog = '';
  let stderrLog = '';
  validProc.stdout.on('data', (chunk: Buffer) => {
    stdoutLog += chunk.toString('utf8');
  });
  validProc.stderr.on('data', (chunk: Buffer) => {
    stderrLog += chunk.toString('utf8');
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 8000;
      const timer = setInterval(() => {
        if (stdoutLog.includes('RES Server listening')) {
          clearInterval(timer);
          resolve();
        } else if (validProc.exitCode !== null) {
          clearInterval(timer);
          reject(new Error(`Production server exited unexpectedly (${validProc.exitCode}): ${stderrLog}`));
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error(`Timed out waiting for production server startup. stderr=${stderrLog}`));
        }
      }, 50);
    });

    const healthRes = await fetch(`http://127.0.0.1:${freePort}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthText = await healthRes.text();
    assert.ok(!healthText.includes(strongSecret));
    assert.ok(!healthText.includes(strongQrSecret));
    assert.ok(!healthText.includes(strongCustSecret));
    assert.ok(!stdoutLog.includes(strongSecret));
    assert.ok(!stderrLog.includes(strongSecret));
  } finally {
    validProc.kill();
    await new Promise<void>((resolve) => validProc.once('exit', () => resolve()));
    for (const suffix of ['', '-wal', '-shm']) {
      const f = `${prodBootDb}${suffix}`;
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  }
});

test('Phase 2 Security Hardening: Pending Takeover, Token Rotation, Socket Auth & Table Session Lifecycle', async () => {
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
  const table7 = qrRes.data.tables.find((t) => t.table_number === 'T7')!;
  const table8 = qrRes.data.tables.find((t) => t.table_number === 'T8')!;
  assert.ok(table7 && table8);

  const db = getDb();

  // 1 & 2. Concurrent QR scans & pending session takeover prevention on Table 7
  const [concA, concB] = await Promise.all([
    api<{ sessionId?: number; token?: string; error?: string }>('/api/customer/qr/verify', {
      method: 'POST',
      body: JSON.stringify({ qrPayload: table7.qrPayload }),
    }),
    api<{ sessionId?: number; token?: string; error?: string }>('/api/customer/qr/verify', {
      method: 'POST',
      body: JSON.stringify({ qrPayload: table7.qrPayload }),
    }),
  ]);
  const statuses = [concA.status, concB.status].sort();
  assert.deepEqual(statuses, [200, 409]);

  const ownerScan = concA.status === 200 ? concA : concB;
  const preOtpToken = ownerScan.data.token!;
  const session7Id = ownerScan.data.sessionId!;

  // Original owner re-scanning with their valid token succeeds idempotently without changing session_token_hash
  const hashBeforeRescan = (
    db.prepare('SELECT session_token_hash FROM customer_sessions WHERE id = ?').get(session7Id) as {
      session_token_hash: string;
    }
  ).session_token_hash;
  const ownerRescan = await api<{ sessionId: number; token: string }>('/api/customer/qr/verify', {
    method: 'POST',
    customerToken: preOtpToken,
    body: JSON.stringify({ qrPayload: table7.qrPayload }),
  });
  assert.equal(ownerRescan.status, 200);
  assert.equal(ownerRescan.data.sessionId, session7Id);
  const hashAfterRescan = (
    db.prepare('SELECT session_token_hash FROM customer_sessions WHERE id = ?').get(session7Id) as {
      session_token_hash: string;
    }
  ).session_token_hash;
  assert.equal(hashAfterRescan, hashBeforeRescan);

  // Connect pre-OTP Socket.IO for session 7
  const preOtpSocket = ioClient(baseUrl, { auth: { customerToken: preOtpToken }, reconnection: false });
  await waitForSocketEvent(preOtpSocket, 'connect');

  // Unauthenticated scanner cannot hijack PENDING_VERIFICATION or OTP_SENT session
  const hijackPending = await api<{ error: string }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: table7.qrPayload }),
  });
  assert.equal(hijackPending.status, 409);

  const otp7Issue = await api<{ otp: string }>(`/api/waiter/sessions/${session7Id}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  assert.equal(otp7Issue.status, 200);

  const hijackOtpSent = await api<{ error: string }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: table7.qrPayload }),
  });
  assert.equal(hijackOtpSent.status, 409);

  // Verify pre-OTP hash was NOT overwritten and pre-OTP token cannot access menu
  assert.equal(
    (
      db.prepare('SELECT session_token_hash FROM customer_sessions WHERE id = ?').get(session7Id) as {
        session_token_hash: string;
      }
    ).session_token_hash,
    hashBeforeRescan
  );
  assert.equal((await api('/api/customer/menu', { customerToken: preOtpToken })).status, 403);

  // 3. Invalid OTP does NOT rotate token or invalidate owner's session token
  const wrongOtpAttempt = await api<{ error: string }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken: preOtpToken,
    body: JSON.stringify({ otp: otp7Issue.data.otp === '123456' ? '654321' : '123456' }),
  });
  assert.equal(wrongOtpAttempt.status, 400);
  assert.equal(
    (
      db.prepare('SELECT session_token_hash FROM customer_sessions WHERE id = ?').get(session7Id) as {
        session_token_hash: string;
      }
    ).session_token_hash,
    hashBeforeRescan
  );

  // 4 & 5. Valid OTP rotates token atomically, invalidates old pre-OTP token & kicks pre-OTP socket
  const preSocketDisconnected = waitForSocketEvent(preOtpSocket, 'disconnect');
  const rawVerifyResp = await fetch(`${baseUrl}/api/customer/verify-otp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-customer-session': preOtpToken,
    },
    body: JSON.stringify({ otp: otp7Issue.data.otp }),
  });
  assert.equal(rawVerifyResp.status, 200);
  const setCookieHeader = rawVerifyResp.headers.get('set-cookie') ?? '';
  assert.match(setCookieHeader, /res_customer_token=/);
  assert.match(setCookieHeader, /HttpOnly/i);
  const verifiedBody = (await rawVerifyResp.json()) as { verified: boolean; token: string };
  assert.equal(verifiedBody.verified, true);
  assert.ok(verifiedBody.token && verifiedBody.token !== preOtpToken);
  await preSocketDisconnected;

  const verifiedToken7 = verifiedBody.token;
  assert.equal(
    (
      db.prepare('SELECT session_token_hash FROM customer_sessions WHERE id = ?').get(session7Id) as {
        session_token_hash: string;
      }
    ).session_token_hash,
    sha256Hex(verifiedToken7)
  );

  // Old pre-OTP token rejected across REST endpoints and Socket.IO
  assert.equal((await api('/api/customer/menu', { customerToken: preOtpToken })).status, 401);
  assert.equal((await api('/api/customer/session', { customerToken: preOtpToken })).status, 401);
  assert.equal(
    (
      await api('/api/customer/orders', {
        method: 'POST',
        customerToken: preOtpToken,
        body: JSON.stringify({ idempotencyKey: 'old-tok-order-001', items: [{ foodItemId: 1, quantity: 1 }] }),
      })
    ).status,
    401
  );

  // 6. Socket access using revoked pre-OTP token is rejected; rotated token connects cleanly
  const badPreSocket = ioClient(baseUrl, { auth: { customerToken: preOtpToken }, reconnection: false });
  await waitForSocketEvent(badPreSocket, 'connect_error');
  badPreSocket.close();

  const activeSocket7 = ioClient(baseUrl, { auth: { customerToken: verifiedToken7 }, reconnection: false });
  await waitForSocketEvent(activeSocket7, 'connect');

  // Verify room subscription tampering is blocked (cannot join another table's session without valid active token, or cross-session join)
  const scan8Init = await api<{ sessionId: number; token: string }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: table8.qrPayload }),
  });
  const joinCrossRes = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
    activeSocket7.emit('join:customer-session', scan8Init.data.token, (res: { ok: boolean; error?: string }) => {
      resolve(res);
    });
  });
  assert.equal(joinCrossRes.ok, false);

  // 8. Table reset to AVAILABLE closes & revokes Table 7's verified session and kicks socket
  const sock7ResetDisconnect = waitForSocketEvent(activeSocket7, 'disconnect');
  const resetTable7 = await api<{ ok: boolean }>(`/api/waiter/tables/${table7.table_id}/status`, {
    method: 'PATCH',
    staffToken: waiterToken,
    body: JSON.stringify({ status: 'AVAILABLE' }),
  });
  assert.equal(resetTable7.status, 200);
  await sock7ResetDisconnect;

  assert.equal((await api('/api/customer/menu', { customerToken: verifiedToken7 })).status, 401);
  assert.equal((await api('/api/customer/session', { customerToken: verifiedToken7 })).status, 401);
  assert.equal(
    (
      await api(`/api/waiter/sessions/${session7Id}/verify`, {
        method: 'POST',
        staffToken: waiterToken,
        body: JSON.stringify({ action: 'ACCEPT' }),
      })
    ).status,
    409
  );

  // 7. Closed session socket connection rejected
  const closedSocket7 = ioClient(baseUrl, { auth: { customerToken: verifiedToken7 }, reconnection: false });
  await waitForSocketEvent(closedSocket7, 'connect_error');
  closedSocket7.close();

  // Table 7 can now be scanned freshly after reset
  const freshScan7 = await api<{ sessionId: number; token: string }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: table7.qrPayload }),
  });
  assert.equal(freshScan7.status, 200);
  assert.notEqual(freshScan7.data.sessionId, session7Id);

  // 9. QR rotation on Table 7 revokes the session associated with the old QR
  const oldQrSock7 = ioClient(baseUrl, { auth: { customerToken: freshScan7.data.token }, reconnection: false });
  await waitForSocketEvent(oldQrSock7, 'connect');
  const oldQrDisconnect = waitForSocketEvent(oldQrSock7, 'disconnect');

  const rotateRes = await api<{ qrPayload: string }>(`/api/manager/qr-codes/${table7.table_id}/rotate`, {
    method: 'POST',
    staffToken: managerToken,
  });
  assert.equal(rotateRes.status, 200);
  await oldQrDisconnect;

  assert.equal((await api('/api/customer/session', { customerToken: freshScan7.data.token })).status, 401);
  // Old QR payload is rejected and new rotated QR works
  const oldQrAttempt = await api('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: table7.qrPayload }),
  });
  assert.equal(oldQrAttempt.status, 404);
  const newQrScan = await api<{ sessionId: number; token: string }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: rotateRes.data.qrPayload }),
  });
  assert.equal(newQrScan.status, 200);

  // 10. Customer logout & REJECTED session lockouts (Table 8)
  const otp8Issue = await api<{ otp: string }>(`/api/waiter/sessions/${scan8Init.data.sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  const verify8Res = await api<{ token: string }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken: scan8Init.data.token,
    body: JSON.stringify({ otp: otp8Issue.data.otp }),
  });
  const verifiedToken8 = verify8Res.data.token;

  const activeSocket8 = ioClient(baseUrl, { auth: { customerToken: verifiedToken8 }, reconnection: false });
  await waitForSocketEvent(activeSocket8, 'connect');
  const logoutDisconnect8 = waitForSocketEvent(activeSocket8, 'disconnect');

  const logoutResp = await fetch(`${baseUrl}/api/customer/logout`, {
    method: 'POST',
    headers: { 'x-customer-session': verifiedToken8 },
  });
  assert.equal(logoutResp.status, 200);
  const clearCookieHdr = logoutResp.headers.get('set-cookie') ?? '';
  assert.match(clearCookieHdr, /res_customer_token=;/);
  await logoutDisconnect8;

  // Logged out token cannot access orders, bills, reviews, or session data, and cannot receive new OTP
  assert.equal((await api('/api/customer/session', { customerToken: verifiedToken8 })).status, 401);
  assert.equal((await api('/api/customer/menu', { customerToken: verifiedToken8 })).status, 401);
  assert.equal(
    (
      await api('/api/customer/orders', {
        method: 'POST',
        customerToken: verifiedToken8,
        body: JSON.stringify({ idempotencyKey: 'logout-ord-001', items: [{ foodItemId: 1, quantity: 1 }] }),
      })
    ).status,
    401
  );
  assert.equal(
    (
      await api('/api/customer/bill/request', {
        method: 'POST',
        customerToken: verifiedToken8,
      })
    ).status,
    401
  );
  assert.equal(
    (
      await api('/api/customer/reviews', {
        method: 'POST',
        customerToken: verifiedToken8,
        body: JSON.stringify({ overallRating: 5 }),
      })
    ).status,
    401
  );
  assert.equal(
    (
      await api(`/api/waiter/sessions/${scan8Init.data.sessionId}/verify`, {
        method: 'POST',
        staffToken: waiterToken,
        body: JSON.stringify({ action: 'ACCEPT' }),
      })
    ).status,
    409
  );

  // Also test REJECTED session cannot be reactivated by waiter OTP issuance
  const rejectRes = await api<{ ok: boolean }>(`/api/waiter/sessions/${newQrScan.data.sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'REJECT' }),
  });
  assert.equal(rejectRes.status, 200);
  const reactivateRejected = await api<{ error: string }>(`/api/waiter/sessions/${newQrScan.data.sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  assert.equal(reactivateRejected.status, 409);
  assert.equal((await api('/api/customer/session', { customerToken: newQrScan.data.token })).status, 401);
});

test('External Google Lens HTTPS QR URL Workflow, Multi-Table Isolation & Tamper Resistance', async () => {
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

  // Reset T2 & T3 to AVAILABLE cleanly so external QR URL scan tests start from idle tables
  const qrList = await api<{
    tables: Array<{ table_id: number; table_number: string; qrPayload: string; qrDataUrl: string }>;
  }>('/api/manager/qr-codes', { staffToken: managerToken });
  assert.equal(qrList.status, 200);

  const t2 = qrList.data.tables.find((t) => t.table_number === 'T2')!;
  const t3 = qrList.data.tables.find((t) => t.table_number === 'T3')!;
  assert.ok(t2 && t3);

  // Verify Manager QR payloads are externally accessible HTTPS URLs for /customer with signed params
  for (const tbl of [t2, t3]) {
    assert.ok(tbl.qrPayload.startsWith('https://'), `QR must be an HTTPS URL, got: ${tbl.qrPayload}`);
    const parsedUrl = new URL(tbl.qrPayload);
    assert.equal(parsedUrl.pathname, '/customer');
    assert.equal(Number(parsedUrl.searchParams.get('tableId')), tbl.table_id);
    assert.ok(parsedUrl.searchParams.get('qrToken'));
    assert.ok(parsedUrl.searchParams.get('signature'));
    assert.ok(tbl.qrDataUrl.startsWith('data:image/png;base64,'));
  }

  await api(`/api/waiter/tables/${t2.table_id}/status`, {
    method: 'PATCH',
    staffToken: waiterToken,
    body: JSON.stringify({ status: 'AVAILABLE' }),
  });
  await api(`/api/waiter/tables/${t3.table_id}/status`, {
    method: 'PATCH',
    staffToken: waiterToken,
    body: JSON.stringify({ status: 'AVAILABLE' }),
  });

  // TEST CASE 4: Tampered QR URL (e.g. changing tableId=2 to tableId=3 or invalid signature/token) MUST be rejected
  const tamperedUrl = new URL(t2.qrPayload);
  tamperedUrl.searchParams.set('tableId', String(t3.table_id));
  const tamperedScan = await api<{ error: string }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: tamperedUrl.toString() }),
  });
  assert.equal(tamperedScan.status, 400);
  assert.match(tamperedScan.data.error, /signature/i);

  const tamperedSigUrl = new URL(t2.qrPayload);
  tamperedSigUrl.searchParams.set('signature', '0'.repeat(64));
  const badSigScan = await api<{ error: string }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: tamperedSigUrl.toString() }),
  });
  assert.equal(badSigScan.status, 400);

  // TEST CASE 1: Customer scans Table T2 via Google Lens URL -> opens T2 session ready for confirmation popup
  const scanT2 = await api<{
    sessionId: number;
    status: string;
    token: string;
    restaurant: { name: string };
    table: { id: number; tableNumber: string };
  }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: t2.qrPayload }),
  });
  assert.equal(scanT2.status, 200);
  assert.equal(scanT2.data.status, 'PENDING_VERIFICATION');
  assert.equal(scanT2.data.table.tableNumber, 'T2');
  assert.ok(scanT2.data.restaurant.name.length > 0);
  let t2Token = scanT2.data.token;

  // Menu MUST remain locked before OTP verification
  assert.equal((await api('/api/customer/menu', { customerToken: t2Token })).status, 403);

  // TEST CASE 2: Click "Yes, Ready!" -> Waiter notified -> Waiter issues OTP -> Wrong/Expired rejected -> Correct OTP unlocks menu
  const waiterSocket = ioClient(baseUrl, { auth: { staffToken: waiterToken } });
  await waitForSocketEvent(waiterSocket, 'connect');
  const waiterReqEvt = waitForSocketEvent(waiterSocket, 'session:verification_requested');

  const reqVerifT2 = await api<{ status: string }>('/api/customer/request-verification', {
    method: 'POST',
    customerToken: t2Token,
  });
  assert.equal(reqVerifT2.status, 200);
  await waiterReqEvt;

  const issueT2 = await api<{ otp: string }>(`/api/waiter/sessions/${scanT2.data.sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  assert.equal(issueT2.status, 200);

  // TEST CASE 5: Incorrect OTP rejected and menu remains locked
  const wrongT2 = await api<{ error: string }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken: t2Token,
    body: JSON.stringify({ otp: issueT2.data.otp === '123456' ? '654321' : '123456' }),
  });
  assert.equal(wrongT2.status, 400);
  assert.equal((await api('/api/customer/menu', { customerToken: t2Token })).status, 403);

  // Correct OTP unlocks menu & rotates token
  const okT2 = await api<{ verified: boolean; token: string }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken: t2Token,
    body: JSON.stringify({ otp: issueT2.data.otp }),
  });
  assert.equal(okT2.status, 200);
  assert.equal(okT2.data.verified, true);
  t2Token = okT2.data.token;

  const menuT2 = await api<{ items: Array<{ id: number; is_available: number }> }>('/api/customer/menu', {
    customerToken: t2Token,
  });
  assert.equal(menuT2.status, 200);
  const availDish = menuT2.data.items.find((i) => i.is_available === 1)!;

  // TEST CASE 3: Separate Table T3 QR URL identifies T3 instead of T2 and places order for T3
  const scanT3 = await api<{
    sessionId: number;
    table: { id: number; tableNumber: string };
    token: string;
  }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: t3.qrPayload }),
  });
  assert.equal(scanT3.status, 200);
  assert.equal(scanT3.data.table.tableNumber, 'T3');
  assert.notEqual(scanT3.data.sessionId, scanT2.data.sessionId);

  let t3Token = scanT3.data.token;
  await api('/api/customer/request-verification', { method: 'POST', customerToken: t3Token });
  const issueT3 = await api<{ otp: string }>(`/api/waiter/sessions/${scanT3.data.sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  const okT3 = await api<{ token: string }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken: t3Token,
    body: JSON.stringify({ otp: issueT3.data.otp }),
  });
  t3Token = okT3.data.token;

  const orderT3 = await api<{ order: { id: number; tableNumber: string } }>('/api/customer/orders', {
    method: 'POST',
    customerToken: t3Token,
    body: JSON.stringify({
      idempotencyKey: 'lens-t3-order-001',
      items: [{ foodItemId: availDish.id, quantity: 1 }],
    }),
  });
  assert.equal(orderT3.status, 201);
  assert.equal(orderT3.data.order.tableNumber, 'T3');

  // TEST CASE 6: Confirm Chef, Waiter, and Manager dashboards see T3's order correctly
  const chefRes = await api<{ orders: Array<{ id: number; table_number: string }> }>('/api/chef/orders', {
    staffToken: chefToken,
  });
  assert.equal(chefRes.status, 200);
  assert.equal(chefRes.data.orders.find((o) => o.id === orderT3.data.order.id)?.table_number, 'T3');

  const waiterDash = await api<{ recentOrders: Array<{ id: number; table_number: string }> }>(
    '/api/waiter/dashboard',
    { staffToken: waiterToken }
  );
  assert.equal(waiterDash.status, 200);
  assert.equal(waiterDash.data.recentOrders.find((o) => o.id === orderT3.data.order.id)?.table_number, 'T3');

  const mgrOverview = await api<{ kpis: { total_orders: number } }>('/api/manager/overview', {
    staffToken: managerToken,
  });
  assert.equal(mgrOverview.status, 200);
  assert.ok(mgrOverview.data.kpis.total_orders > 0);

  waiterSocket.disconnect();
});

test('Gemini 3.5 Flash-Lite Interactions API Migration & Error Handling', async () => {
  assert.equal(env.geminiModel, 'gemini-3.5-flash-lite');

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

  const qrList = await api<{
    tables: Array<{ table_id: number; table_number: string; qrPayload: string }>;
  }>('/api/manager/qr-codes', { staffToken: managerToken });
  const t1 = qrList.data.tables.find((t) => t.table_number === 'T1')!;

  await api(`/api/waiter/tables/${t1.table_id}/status`, {
    method: 'PATCH',
    staffToken: waiterToken,
    body: JSON.stringify({ status: 'AVAILABLE' }),
  });

  const scanT1 = await api<{ sessionId: number; token: string }>('/api/customer/qr/verify', {
    method: 'POST',
    body: JSON.stringify({ qrPayload: t1.qrPayload }),
  });
  assert.equal(scanT1.status, 200);
  const issueOtp = await api<{ otp: string }>(`/api/waiter/sessions/${scanT1.data.sessionId}/verify`, {
    method: 'POST',
    staffToken: waiterToken,
    body: JSON.stringify({ action: 'ACCEPT' }),
  });
  const verifyOtp = await api<{ token: string }>('/api/customer/verify-otp', {
    method: 'POST',
    customerToken: scanT1.data.token,
    body: JSON.stringify({ otp: issueOtp.data.otp }),
  });
  const customerToken = verifyOtp.data.token;

  const menuRes = await api<{ items: Array<{ id: number; name: string; is_available: number; price_cents: number }> }>(
    '/api/customer/menu',
    { customerToken }
  );
  const availDishes = menuRes.data.items.filter((i) => i.is_available === 1);
  assert.ok(availDishes.length >= 2);
  const primaryDish = availDishes[0];
  const recommendedDish = availDishes[1];

  const prevKey = env.geminiApiKey;
  const origFetch = globalThis.fetch;
  try {
    env.geminiApiKey = 'fake-test-gemini-secret-key-987654';
    const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    let mockMode: 'ok' | 'invalid_key' | 'network_error' = 'ok';

    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const reqUrl = input instanceof Request ? input.url : String(input);
      if (!reqUrl.includes('generativelanguage.googleapis.com')) {
        return origFetch(input, init);
      }

      const rawBody =
        input instanceof Request ? await input.clone().text() : typeof init?.body === 'string' ? init.body : '{}';
      const parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
      capturedRequests.push({ url: reqUrl, body: parsedBody });

      if (mockMode === 'network_error') {
        throw new Error(`connect ECONNREFUSED ${env.geminiApiKey}`);
      }

      if (mockMode === 'invalid_key') {
        return new Response(
          JSON.stringify([
            {
              error: {
                code: 400,
                message: 'API key not valid. Please pass a valid API key.',
                status: 'INVALID_ARGUMENT',
              },
            },
          ]),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }

      const isJsonSchemaCall = Boolean(parsedBody.response_format);
      const textPayload = isJsonSchemaCall
        ? JSON.stringify({
            recommendations: [
              { foodItemId: recommendedDish.id, reason: 'Pairs well within your budget.' },
              { foodItemId: 999999, reason: 'Non-existent dish must be filtered out.' },
            ],
          })
        : '1. Promote top-selling starters with high ratings.\n2. Highlight combo meals.';

      return new Response(
        JSON.stringify({
          id: 'int_test_001',
          status: 'completed',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: textPayload }] }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    // 1. Customer AI recommendations (including budget preference note) via Interactions API
    const custAiRes = await api<{ recommendations: Array<{ item: { id: number; name: string; customizationConfig: unknown }; reason: string }> }>(
      '/api/customer/ai-recommendations',
      {
        method: 'POST',
        customerToken,
        body: JSON.stringify({
          selectedFoodItemId: primaryDish.id,
          preferredDiet: 'ALL',
          preferenceNote: 'under 400 rupees light meal',
          cartFoodItemIds: [primaryDish.id],
        }),
      }
    );
    assert.equal(custAiRes.status, 200);
    assert.equal(custAiRes.data.recommendations.length, 1);
    assert.equal(custAiRes.data.recommendations[0].item.id, recommendedDish.id);
    assert.equal(custAiRes.data.recommendations[0].reason, 'Pairs well within your budget.');
    assert.ok(custAiRes.data.recommendations[0].item.customizationConfig);

    // 2. Manager AI recommendations via Interactions API
    const mgrAiRes = await api<{ recommendations: string; generatedAt: string }>(
      '/api/manager/ai-recommendations',
      {
        method: 'POST',
        staffToken: managerToken,
      }
    );
    assert.equal(mgrAiRes.status, 200);
    assert.match(mgrAiRes.data.recommendations, /Promote top-selling starters/);
    assert.ok(mgrAiRes.data.generatedAt);

    // Verify wire protocol of both SDK requests
    assert.equal(capturedRequests.length, 2);
    for (const reqInfo of capturedRequests) {
      assert.match(reqInfo.url, /\/v1\/interactions$/);
      assert.ok(!reqInfo.url.includes(env.geminiApiKey), 'API key must not be in URL query string');
      assert.equal(reqInfo.body.model, 'gemini-3.5-flash-lite');
      assert.equal(typeof reqInfo.body.input, 'string');
      assert.equal(reqInfo.body.generation_config, undefined);
    }
    assert.match(String(capturedRequests[0].body.input), /under 400 rupees light meal/);
    assert.deepEqual(
      (capturedRequests[0].body.response_format as { type: string; mime_type: string }).mime_type,
      'application/json'
    );

    // 3. Invalid API key handling -> 502 with clean extracted message and no key leak
    mockMode = 'invalid_key';
    const invalidKeyCust = await api<{ error: string }>('/api/customer/ai-recommendations', {
      method: 'POST',
      customerToken,
      body: JSON.stringify({ preferredDiet: 'ALL', cartFoodItemIds: [] }),
    });
    assert.equal(invalidKeyCust.status, 502);
    assert.match(invalidKeyCust.data.error, /API key not valid/i);
    assert.ok(!invalidKeyCust.data.error.includes(env.geminiApiKey));

    const invalidKeyMgr = await api<{ error: string }>('/api/manager/ai-recommendations', {
      method: 'POST',
      staffToken: managerToken,
    });
    assert.equal(invalidKeyMgr.status, 502);
    assert.match(invalidKeyMgr.data.error, /API key not valid/i);

    // 4. Network / upstream failure handling -> 502 with sanitized error (never exposes GEMINI_API_KEY)
    mockMode = 'network_error';
    const netFailRes = await api<{ error: string }>('/api/customer/ai-recommendations', {
      method: 'POST',
      customerToken,
      body: JSON.stringify({ preferredDiet: 'ALL', cartFoodItemIds: [] }),
    });
    assert.equal(netFailRes.status, 502);
    assert.ok(!netFailRes.data.error.includes(env.geminiApiKey));
  } finally {
    globalThis.fetch = origFetch;
    env.geminiApiKey = prevKey;
  }
});

