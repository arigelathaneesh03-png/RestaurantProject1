import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const DEV_FALLBACK_SECRETS = {
  JWT_SECRET: 'res-dev-jwt-secret-change-in-production',
  QR_HMAC_SECRET: 'res-dev-qr-hmac-secret-change-in-production',
  CUSTOMER_SESSION_SECRET: 'res-dev-customer-session-secret-change-in-production',
} as const;

type RequiredSecretKey = keyof typeof DEV_FALLBACK_SECRETS;

const KNOWN_INSECURE_SECRETS = new Set<string>(Object.values(DEV_FALLBACK_SECRETS));

export function validateProductionSecrets(sourceEnv: NodeJS.ProcessEnv = process.env): void {
  const nodeEnv = (sourceEnv.NODE_ENV ?? 'development').trim().toLowerCase();
  if (nodeEnv !== 'production') {
    return;
  }

  const requiredKeys: RequiredSecretKey[] = ['JWT_SECRET', 'QR_HMAC_SECRET', 'CUSTOMER_SESSION_SECRET'];
  const invalidVars: string[] = [];

  for (const key of requiredKeys) {
    const raw = sourceEnv[key];
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) {
      invalidVars.push(`${key} (missing or empty)`);
    } else if (KNOWN_INSECURE_SECRETS.has(trimmed)) {
      invalidVars.push(`${key} (uses development fallback value)`);
    }
  }

  if (invalidVars.length > 0) {
    throw new Error(
      `[RES Security] Refusing to start in production mode. Invalid or missing required environment variable(s): ${invalidVars.join(', ')}.`
    );
  }
}

function readCryptographicSecret(key: RequiredSecretKey): string {
  const trimmed = (process.env[key] ?? '').trim();
  if (trimmed) {
    return trimmed;
  }
  const isProd = (process.env.NODE_ENV ?? 'development').trim().toLowerCase() === 'production';
  return isProd ? '' : DEV_FALLBACK_SECRETS[key];
}

validateProductionSecrets(process.env);

const rawClientOrigin = (process.env.CLIENT_ORIGIN ?? 'http://localhost:5173')
  .trim()
  .replace(/\/+$/, '');
const defaultQrAppUrl = rawClientOrigin.startsWith('https://')
  ? rawClientOrigin
  : 'https://restaurantproject1-client.vercel.app';

export const env = {
  port: Number(process.env.PORT ?? 4000),
  nodeEnv: (process.env.NODE_ENV ?? 'development').trim(),
  clientOrigin: rawClientOrigin,
  qrAppUrl: (process.env.QR_APP_URL ?? process.env.PUBLIC_APP_URL ?? defaultQrAppUrl)
    .trim()
    .replace(/\/+$/, ''),
  dbPath: path.resolve(process.cwd(), process.env.DB_PATH ?? './data/res.db'),
  uploadsDir: path.resolve(process.cwd(), process.env.UPLOADS_DIR ?? './uploads'),
  jwtSecret: readCryptographicSecret('JWT_SECRET'),
  qrHmacSecret: readCryptographicSecret('QR_HMAC_SECRET'),
  customerSessionSecret: readCryptographicSecret('CUSTOMER_SESSION_SECRET'),
  phonePeMerchantId: (process.env.PHONEPE_MERCHANT_ID ?? '').trim(),
  phonePeSaltKey: (process.env.PHONEPE_SALT_KEY ?? '').trim(),
  phonePeSaltIndex: (process.env.PHONEPE_SALT_INDEX ?? '1').trim(),
  phonePeEnv: (process.env.PHONEPE_ENV ?? 'SANDBOX').trim().toUpperCase(),
  upiVpa: (process.env.UPI_VPA ?? '').trim(),
  upiMerchantName: (process.env.UPI_MERCHANT_NAME ?? '').trim(),
  geminiApiKey: (process.env.GEMINI_API_KEY ?? '').trim(),
  geminiModel: (process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite').trim(),
};

export function getExternalIntegrationsStatus() {
  const phonePeConfigured = Boolean(env.phonePeMerchantId && env.phonePeSaltKey);
  const upiConfigured = Boolean(env.upiVpa);
  const geminiConfigured = Boolean(env.geminiApiKey);
  return {
    phonePe: {
      configured: phonePeConfigured,
      missing: [
        ...(!env.phonePeMerchantId ? ['PHONEPE_MERCHANT_ID'] : []),
        ...(!env.phonePeSaltKey ? ['PHONEPE_SALT_KEY'] : []),
      ],
    },
    upi: {
      configured: upiConfigured,
      missing: !env.upiVpa ? ['UPI_VPA'] : [],
    },
    aiRecommendations: {
      configured: geminiConfigured,
      missing: !env.geminiApiKey ? ['GEMINI_API_KEY'] : [],
    },
  };
}
