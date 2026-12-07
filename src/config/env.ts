import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(4000),
    FRONTEND_URL: z.string().default('http://localhost:5173'),
    ADMIN_URL: z.string().default('http://localhost:5174'),
    CORS_ALLOWED_ORIGINS: z.string().default(''),
    DATABASE_URL: z
        .string()
        .default('postgresql://postgres:postgres@localhost:5432/the_sniff_co?schema=public'),
    JWT_ACCESS_SECRET: z.string().min(16).default('dev_access_secret_change_in_production_32ch'),
    JWT_REFRESH_SECRET: z.string().min(16).default('dev_refresh_secret_change_in_production_32ch'),
    JWT_ACCESS_EXPIRES_IN: z.string().default('15m'),
    JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),
    COOKIE_DOMAIN: z.string().optional(),
    COOKIE_SAME_SITE: z.enum(['lax', 'strict', 'none']).optional(),
    CSRF_SECRET: z.string().min(16).default('dev_csrf_secret_change_in_production_32ch'),
    SEED_DEMO_CUSTOMER: z.enum(['true', 'false']).default('false'),
    RAZORPAY_KEY_ID: z.string().default(''),
    RAZORPAY_KEY_SECRET: z.string().default(''),
    RAZORPAY_WEBHOOK_SECRET: z.string().default(''),
    RAZORPAY_MODE: z.enum(['test', 'live']).default('test'),
    STORAGE_PROVIDER: z.enum(['local', 'cloudinary', 's3', 'r2']).default('local'),
    CLOUDINARY_CLOUD_NAME: z.string().default(''),
    CLOUDINARY_API_KEY: z.string().default(''),
    CLOUDINARY_API_SECRET: z.string().default(''),
    S3_ENDPOINT: z.string().default(''),
    S3_BUCKET: z.string().default(''),
    S3_REGION: z.string().default('auto'),
    S3_ACCESS_KEY_ID: z.string().default(''),
    S3_SECRET_ACCESS_KEY: z.string().default(''),
    R2_ACCOUNT_ID: z.string().default(''),
    R2_ACCESS_KEY_ID: z.string().default(''),
    R2_SECRET_ACCESS_KEY: z.string().default(''),
    R2_BUCKET_NAME: z.string().default(''),
    R2_S3_ENDPOINT: z.string().default(''),
    R2_PUBLIC_BASE_URL: z.string().default(''),
    SHIPPING_PROVIDER: z.enum(['modular', 'shiprocket', 'ekart']).default('ekart'),
    SHIPROCKET_EMAIL: z.string().default(''),
    SHIPROCKET_PASSWORD: z.string().default(''),
    EKART_BASE_URL: z.string().default('https://app.elite.ekartlogistics.in'),
    EKART_CLIENT_ID: z.string().default(''),
    EKART_USERNAME: z.string().default(''),
    EKART_PASSWORD: z.string().default(''),
    EKART_WEBHOOK_SECRET: z.string().default(''),
    EKART_PICKUP_ALIAS: z.string().default('Primary Warehouse'),
    EKART_SELLER_NAME: z.string().default('The Sniff Co.'),
    EKART_SELLER_ADDRESS: z.string().default(''),
    EKART_SELLER_GST_TIN: z.string().default(''),
    OTP_MODE: z.enum(['development', 'production']).default('development'),
    ENABLE_TEST_OTP: z
        .string()
        .optional()
        .transform((v) => v === 'true' || v === undefined)
        .default('true'),
    SMTP_HOST: z.string().default(''),
    SMTP_PORT: z.coerce.number().int().positive().default(587),
    SMTP_SECURE: z
        .string()
        .optional()
        .transform((v) => v === 'true'),
    SMTP_USER: z.string().default(''),
    SMTP_PASS: z.string().default(''),
    SMTP_FROM_NAME: z.string().default('The Sniff Co.'),
    SMTP_FROM_EMAIL: z.string().default(''),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
    console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
    process.exit(1);
}

const isProduction = parsed.data.NODE_ENV === 'production';
const allowDevInProd =
    process.env.ALLOW_DEV_IN_PRODUCTION === 'true' ||
    process.env.VERCEL_ENV === 'preview' ||
    process.env.VERCEL_ENV === 'development';

if (
    isProduction &&
    !allowDevInProd &&
    (parsed.data.JWT_ACCESS_SECRET.startsWith('dev_') ||
        parsed.data.JWT_REFRESH_SECRET.startsWith('dev_'))
) {
    console.warn(
        'SECURITY WARNING: Running in production with development JWT secrets. Set JWT_ACCESS_SECRET and JWT_REFRESH_SECRET in environment variables.'
    );
    if (!process.env.VERCEL) {
        process.exit(1);
    }
}

if (
    isProduction &&
    !allowDevInProd &&
    (parsed.data.OTP_MODE === 'development' || parsed.data.ENABLE_TEST_OTP === true)
) {
    console.warn(
        'SECURITY WARNING: Running in production with development OTP mode enabled. Set OTP_MODE=production and disable test OTP, or set ALLOW_DEV_IN_PRODUCTION=true.'
    );
    if (!process.env.VERCEL) {
        process.exit(1);
    }
}

export const env = parsed.data;
