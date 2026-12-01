"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CSRF_NONCE_COOKIE = exports.GUEST_SESSION_COOKIE = exports.CUSTOMER_SESSION_COOKIE = void 0;
exports.isSecureRequest = isSecureRequest;
exports.buildCookieOptions = buildCookieOptions;
exports.clearLegacyJwtCookies = clearLegacyJwtCookies;
exports.clearLegacyAndSessionCookies = clearLegacyAndSessionCookies;
exports.clearGuestSessionCookies = clearGuestSessionCookies;
const env_1 = require("../config/env");
exports.CUSTOMER_SESSION_COOKIE = 'sid';
exports.GUEST_SESSION_COOKIE = 'gsid';
exports.CSRF_NONCE_COOKIE = 'csrfNonce';
function isSecureRequest(req) {
    if (process.env.VERCEL === '1')
        return true;
    if (req) {
        const forwardedProto = req.headers['x-forwarded-proto']
            ?.split(',')[0]
            ?.trim()
            ?.toLowerCase();
        if (req.secure || forwardedProto === 'https') {
            return true;
        }
        return false;
    }
    return env_1.env.NODE_ENV === 'production';
}
/**
 * Returns request-aware HTTP-only cookie attributes.
 * Never sets Secure:true on plain HTTP requests (localhost HTTP or supertest)
 * while enforcing Secure:true + SameSite=None/Lax appropriately on Vercel/HTTPS.
 */
function buildCookieOptions(maxAge, req, options) {
    const secure = isSecureRequest(req);
    const envSameSite = env_1.env.COOKIE_SAME_SITE;
    let sameSite = options?.sameSiteOverride ?? envSameSite ?? (secure ? 'none' : 'lax');
    // Browsers reject SameSite=None cookies unless Secure=true
    if (sameSite === 'none' && !secure) {
        sameSite = 'lax';
    }
    const validDomain = env_1.env.COOKIE_DOMAIN &&
        env_1.env.COOKIE_DOMAIN !== 'localhost' &&
        !env_1.env.COOKIE_DOMAIN.includes('localhost')
        ? env_1.env.COOKIE_DOMAIN
        : undefined;
    return {
        httpOnly: options?.httpOnly ?? true,
        secure,
        sameSite,
        path: '/',
        ...(sameSite === 'none' && secure ? { partitioned: true } : {}),
        ...(validDomain ? { domain: validDomain } : {}),
        ...(maxAge !== undefined ? { maxAge } : {}),
    };
}
function clearLegacyJwtCookies(res, req) {
    const opts = buildCookieOptions(undefined, req);
    res.clearCookie('accessToken', opts);
    res.clearCookie('refreshToken', opts);
}
function clearLegacyAndSessionCookies(res, req) {
    const opts = buildCookieOptions(undefined, req);
    res.clearCookie(exports.CUSTOMER_SESSION_COOKIE, opts);
    clearLegacyJwtCookies(res, req);
}
function clearGuestSessionCookies(res, req) {
    const opts = buildCookieOptions(undefined, req);
    res.clearCookie(exports.GUEST_SESSION_COOKIE, opts);
    res.clearCookie('guestCartToken', opts);
}
