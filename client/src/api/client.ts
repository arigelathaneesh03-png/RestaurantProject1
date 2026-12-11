import { io, Socket } from 'socket.io-client';

export const API_BASE_URL = (import.meta.env.VITE_API_URL ?? '').trim().replace(/\/+$/, '');

export function resolveApiUrl(url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  if (!API_BASE_URL) return url;
  return `${API_BASE_URL}${url.startsWith('/') ? url : `/${url}`}`;
}

export function resolveAssetUrl(url?: string | null): string {
  if (!url) return '';
  if (/^(https?:|data:|blob:)/i.test(url)) return url;
  if (!API_BASE_URL) return url;
  return `${API_BASE_URL}${url.startsWith('/') ? url : `/${url}`}`;
}

export class ApiError extends Error {
  status: number;
  data: Record<string, unknown>;

  constructor(message: string, status: number, data: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export async function apiFetch<T>(
  url: string,
  options: RequestInit & { customerToken?: string | null; staffToken?: string | null } = {}
): Promise<T> {
  const { customerToken, staffToken, headers, body, ...rest } = options;
  const finalHeaders = new Headers(headers);

  if (!(body instanceof FormData) && !finalHeaders.has('Content-Type')) {
    finalHeaders.set('Content-Type', 'application/json');
  }
  if (customerToken) {
    finalHeaders.set('x-customer-session', customerToken);
  }
  if (staffToken) {
    finalHeaders.set('Authorization', `Bearer ${staffToken}`);
  }

  const res = await fetch(resolveApiUrl(url), {
    ...rest,
    headers: finalHeaders,
    body,
    credentials: 'include',
  });

  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = { error: text };
  }

  if (!res.ok) {
    throw new ApiError(
      String(json.error ?? `Request failed (${res.status})`),
      res.status,
      json
    );
  }

  return json as T;
}

export function formatMoney(cents: number, currency = 'INR'): string {
  const value = (cents ?? 0) / 100;
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency,
    minimumFractionDigits: value % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(value);
}

export function formatTimeAgo(iso: string): string {
  if (!iso) return '';
  const normalized = iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z';
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(normalized).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return new Date(normalized).toLocaleDateString();
}

export function createSocketConnection(auth: {
  staffToken?: string | null;
  customerToken?: string | null;
}): Socket {
  return io(API_BASE_URL || '/', {
    path: '/socket.io',
    withCredentials: true,
    auth: {
      staffToken: auth.staffToken ?? undefined,
      customerToken: auth.customerToken ?? undefined,
    },
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
  });
}

export function newIdempotencyKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
