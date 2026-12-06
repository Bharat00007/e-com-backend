import { env } from '../config/env';

const configuredOrigins = [
  ...env.FRONTEND_URL.split(','),
  ...env.ADMIN_URL.split(','),
  ...env.CORS_ALLOWED_ORIGINS.split(','),
  process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '',
]
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);

/** Checks if a request Origin is permitted for CORS and CSRF validation. */
export function isOriginAllowed(origin?: string): boolean {
  if (!origin) return true;
  const normalized = origin.trim().replace(/\/+$/, '');
  if (configuredOrigins.includes(normalized)) return true;

  // Local development origins allowed in non-production environments
  if (env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(normalized)) {
    return true;
  }

  // Official production custom domain
  if (/^https:\/\/([a-z0-9-]+\.)*thesniff\.co$/i.test(normalized)) {
    return true;
  }

  return false;
}
