"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isOriginAllowed = isOriginAllowed;
const env_1 = require("../config/env");
const DEFAULT_DEPLOYED_ORIGINS = [
    'https://e-com-admin-six-eosin.vercel.app',
    'https://e-com-frontend-delta.vercel.app',
];
const configuredOrigins = [
    ...DEFAULT_DEPLOYED_ORIGINS,
    ...env_1.env.FRONTEND_URL.split(','),
    ...env_1.env.ADMIN_URL.split(','),
    ...env_1.env.CORS_ALLOWED_ORIGINS.split(','),
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '',
]
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
/** Checks if a request Origin is permitted for CORS and CSRF validation. */
function isOriginAllowed(origin) {
    if (!origin)
        return true;
    const normalized = origin.trim().replace(/\/+$/, '');
    if (configuredOrigins.includes(normalized))
        return true;
    // Local development origins allowed in non-production environments
    if (env_1.env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(normalized)) {
        return true;
    }
    // Official production custom domain
    if (/^https:\/\/([a-z0-9-]+\.)*thesniff\.co$/i.test(normalized)) {
        return true;
    }
    return false;
}
