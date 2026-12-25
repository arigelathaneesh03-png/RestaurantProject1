import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { env } from '../config/env.js';

export type StaffRole = 'CHEF' | 'WAITER' | 'MANAGER';
export type AllRole = StaffRole | 'CUSTOMER';

export interface StaffTokenPayload {
  userId: number;
  restaurantId: number;
  role: StaffRole;
  email: string;
  fullName: string;
}

export interface CustomerSessionTokenPayload {
  sessionId: number;
  restaurantId: number;
  tableId: number;
  role: 'CUSTOMER';
  phase?: 'PENDING' | 'VERIFIED';
  jti?: string;
}

export function hashPassword(password: string): string {
  return bcrypt.hashSync(password, 10);
}

export function verifyPassword(password: string, hash: string): boolean {
  return bcrypt.compareSync(password, hash);
}

export function signStaffJwt(payload: StaffTokenPayload): string {
  return jwt.sign(payload, env.jwtSecret, { expiresIn: '12h' });
}

export function verifyStaffJwt(token: string): StaffTokenPayload {
  return jwt.verify(token, env.jwtSecret) as StaffTokenPayload;
}

export function signCustomerSessionJwt(payload: CustomerSessionTokenPayload): string {
  const tokenPayload: CustomerSessionTokenPayload = {
    ...payload,
    jti: payload.jti ?? crypto.randomBytes(16).toString('hex'),
  };
  return jwt.sign(tokenPayload, env.customerSessionSecret, { expiresIn: '8h' });
}

export function verifyCustomerSessionJwt(token: string): CustomerSessionTokenPayload {
  return jwt.verify(token, env.customerSessionSecret) as CustomerSessionTokenPayload;
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function signQrPayload(restaurantId: number, tableId: number, qrToken: string): string {
  const message = `${restaurantId}:${tableId}:${qrToken}`;
  return crypto.createHmac('sha256', env.qrHmacSecret).update(message).digest('hex');
}

export function verifyQrSignature(
  restaurantId: number,
  tableId: number,
  qrToken: string,
  signature: string
): boolean {
  const expected = signQrPayload(restaurantId, tableId, qrToken);
  const expectedBuf = Buffer.from(expected, 'hex');
  const providedBuf = Buffer.from(signature, 'hex');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

export function buildQrString(restaurantId: number, tableId: number, qrToken: string, signature: string): string {
  const params = new URLSearchParams({
    restaurantId: String(restaurantId),
    tableId: String(tableId),
    qrToken,
    signature,
  });
  return `${env.qrAppUrl}/customer?${params.toString()}`;
}

export function generateNumericOtp(length = 6): string {
  const min = 10 ** (length - 1);
  const max = 10 ** length;
  return String(crypto.randomInt(min, max));
}
