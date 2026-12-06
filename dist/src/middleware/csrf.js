"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.csrfProtection = csrfProtection;
const errors_1 = require("../utils/errors");
const origins_1 = require("../utils/origins");
const sessionService_1 = require("../services/sessionService");
const cookies_1 = require("../utils/cookies");
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
function extractRefererOrigin(referer) {
    if (!referer)
        return undefined;
    try {
        return new URL(referer).origin;
    }
    catch {
        return undefined;
    }
}
/**
 * Enforces Origin/Referer checks and synchronizer CSRF tokens on state-changing routes.
 * Cookie-authenticated requests must present an `x-csrf-token` header matching the
 * server-managed PostgreSQL session secret (CustomerSession, GuestSession, or pre-auth nonce).
 */
async function csrfProtection(req, _res, next) {
    if (SAFE_METHODS.has(req.method.toUpperCase())) {
        next();
        return;
    }
    // Payment and carrier webhooks are verified using HMAC-SHA256 signatures rather than browser cookies
    if (req.path === '/payments/webhook' ||
        req.originalUrl.endsWith('/payments/webhook') ||
        req.path === '/shipping/ekart/webhook' ||
        req.originalUrl.endsWith('/shipping/ekart/webhook')) {
        next();
        return;
    }
    // Session rotation endpoint issues fresh CSRF tokens after origin verification
    if (req.path === '/auth/refresh' || req.originalUrl.endsWith('/auth/refresh')) {
        next();
        return;
    }
    // Admin routes authenticated via explicit Bearer tokens do not rely on ambient customer cookies
    const authHeader = req.headers.authorization;
    const isBearerAuth = Boolean(authHeader && authHeader.startsWith('Bearer '));
    const isAdminRoute = req.path.startsWith('/admin') || req.originalUrl.includes('/admin') || req.originalUrl.includes('/auth/admin');
    if (isBearerAuth && isAdminRoute) {
        next();
        return;
    }
    // 1. Validate Origin / Referer against exact allowed origins
    const originHeader = req.headers.origin;
    const refererOrigin = extractRefererOrigin(req.headers.referer);
    const requestOrigin = originHeader || refererOrigin;
    if (requestOrigin && !(0, origins_1.isOriginAllowed)(requestOrigin)) {
        next(new errors_1.AppError('Cross-site request origin denied', 403, 'CSRF_ORIGIN_DENIED'));
        return;
    }
    // 2. Enforce CSRF token verification when browser session cookies are present
    const sidCookie = req.cookies?.[cookies_1.CUSTOMER_SESSION_COOKIE];
    const gsidCookie = req.cookies?.[cookies_1.GUEST_SESSION_COOKIE];
    const legacyCookie = (req.cookies?.accessToken || req.cookies?.guestCartToken);
    const csrfNonceCookie = req.cookies?.[cookies_1.CSRF_NONCE_COOKIE];
    const hasCookieCredential = Boolean(sidCookie || gsidCookie || legacyCookie);
    if (!hasCookieCredential) {
        next();
        return;
    }
    const providedCsrf = req.headers['x-csrf-token']?.trim();
    if (!providedCsrf) {
        next(new errors_1.AppError('CSRF security token required for state-changing request', 403, 'CSRF_TOKEN_INVALID'));
        return;
    }
    if (sidCookie) {
        const validated = req.customerSession && req.customer
            ? { session: req.customerSession, customer: req.customer }
            : await (0, sessionService_1.validateCustomerSession)(sidCookie);
        if (validated) {
            const expected = (0, sessionService_1.computeSessionCsrfToken)(validated.session.id, validated.session.csrfSecret);
            if ((0, sessionService_1.timingSafeTokenEqual)(providedCsrf, expected)) {
                if (!req.customer)
                    req.customer = validated.customer;
                if (!req.customerSession)
                    req.customerSession = validated.session;
                next();
                return;
            }
            next(new errors_1.AppError('Invalid CSRF security token for session', 403, 'CSRF_TOKEN_INVALID'));
            return;
        }
    }
    if (gsidCookie) {
        const guestSession = req.guestSession ?? (await (0, sessionService_1.validateGuestSession)(gsidCookie));
        if (guestSession) {
            const expected = (0, sessionService_1.computeSessionCsrfToken)(guestSession.id, guestSession.csrfSecret);
            if ((0, sessionService_1.timingSafeTokenEqual)(providedCsrf, expected)) {
                if (!req.guestSession) {
                    req.guestSession = { id: guestSession.id, csrfSecret: guestSession.csrfSecret };
                }
                next();
                return;
            }
            next(new errors_1.AppError('Invalid CSRF security token for guest session', 403, 'CSRF_TOKEN_INVALID'));
            return;
        }
    }
    if (csrfNonceCookie) {
        const expected = (0, sessionService_1.computePreAuthCsrfToken)(csrfNonceCookie);
        if ((0, sessionService_1.timingSafeTokenEqual)(providedCsrf, expected)) {
            next();
            return;
        }
    }
    next(new errors_1.AppError('CSRF security token validation failed', 403, 'CSRF_TOKEN_INVALID'));
}
