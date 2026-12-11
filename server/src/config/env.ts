import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

export const env = {
  port: Number(process.env.PORT ?? 4000),
  nodeEnv: process.env.NODE_ENV ?? 'development',
  clientOrigin: process.env.CLIENT_ORIGIN ?? 'http://localhost:5173',
  dbPath: path.resolve(process.cwd(), process.env.DB_PATH ?? './data/res.db'),
  uploadsDir: path.resolve(process.cwd(), process.env.UPLOADS_DIR ?? './uploads'),
  jwtSecret: process.env.JWT_SECRET ?? 'res-dev-jwt-secret-change-in-production',
  qrHmacSecret: process.env.QR_HMAC_SECRET ?? 'res-dev-qr-hmac-secret-change-in-production',
  customerSessionSecret:
    process.env.CUSTOMER_SESSION_SECRET ?? 'res-dev-customer-session-secret-change-in-production',
  phonePeMerchantId: (process.env.PHONEPE_MERCHANT_ID ?? '').trim(),
  phonePeSaltKey: (process.env.PHONEPE_SALT_KEY ?? '').trim(),
  phonePeSaltIndex: (process.env.PHONEPE_SALT_INDEX ?? '1').trim(),
  phonePeEnv: (process.env.PHONEPE_ENV ?? 'SANDBOX').trim().toUpperCase(),
  upiVpa: (process.env.UPI_VPA ?? '').trim(),
  upiMerchantName: (process.env.UPI_MERCHANT_NAME ?? '').trim(),
  geminiApiKey: (process.env.GEMINI_API_KEY ?? '').trim(),
  geminiModel: (process.env.GEMINI_MODEL ?? 'gemini-2.5-flash').trim(),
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
