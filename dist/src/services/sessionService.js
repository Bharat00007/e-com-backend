"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.computeSessionCsrfToken = computeSessionCsrfToken;
exports.computePreAuthCsrfToken = computePreAuthCsrfToken;
exports.timingSafeTokenEqual = timingSafeTokenEqual;
exports.createCustomerSession = createCustomerSession;
exports.rotateCustomerSession = rotateCustomerSession;
exports.validateCustomerSession = validateCustomerSession;
exports.revokeCustomerSession = revokeCustomerSession;
exports.createGuestSession = createGuestSession;
exports.validateGuestSession = validateGuestSession;
exports.issuePreAuthCsrfCookie = issuePreAuthCsrfCookie;
exports.mergeGuestSessionCartAtomically = mergeGuestSessionCartAtomically;
exports.clearMergedGuestCookie = clearMergedGuestCookie;
const crypto_1 = __importDefault(require("crypto"));
const prisma_1 = require("../config/prisma");
const env_1 = require("../config/env");
const jwt_1 = require("../utils/jwt");
const cookies_1 = require("../utils/cookies");
const CUSTOMER_SESSION_DEFAULT_MS = 24 * 60 * 60 * 1000;
const CUSTOMER_SESSION_REMEMBER_MS = 30 * 24 * 60 * 60 * 1000;
const GUEST_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ACTIVITY_TOUCH_THROTTLE_MS = 60 * 1000;
function extractClientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) {
        return forwarded.split(',')[0].trim().slice(0, 64);
    }
    return req.ip ? req.ip.slice(0, 64) : null;
}
function extractUserAgent(req) {
    const ua = req.headers['user-agent'];
    return typeof ua === 'string' ? ua.slice(0, 255) : null;
}
function computeSessionCsrfToken(sessionId, csrfSecret) {
    return crypto_1.default
        .createHmac('sha256', env_1.env.CSRF_SECRET)
        .update(`${sessionId}:${csrfSecret}`)
        .digest('hex');
}
function computePreAuthCsrfToken(nonce) {
    return crypto_1.default.createHmac('sha256', env_1.env.CSRF_SECRET).update(`preauth:${nonce}`).digest('hex');
}
function timingSafeTokenEqual(a, b) {
    if (!a || !b)
        return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length)
        return false;
    return crypto_1.default.timingSafeEqual(bufA, bufB);
}
async function createCustomerSession(req, res, customerId, rememberMe = true) {
    const rawToken = crypto_1.default.randomBytes(32).toString('hex');
    const csrfSecret = crypto_1.default.randomBytes(24).toString('hex');
    const ttlMs = rememberMe ? CUSTOMER_SESSION_REMEMBER_MS : CUSTOMER_SESSION_DEFAULT_MS;
    const expiresAt = new Date(Date.now() + ttlMs);
    const session = await prisma_1.prisma.customerSession.create({
        data: {
            tokenHash: (0, jwt_1.hashToken)(rawToken),
            csrfSecret,
            customerId,
            userAgent: extractUserAgent(req),
            ipAddress: extractClientIp(req),
            lastActivityAt: new Date(),
            expiresAt,
        },
    });
    const csrfToken = computeSessionCsrfToken(session.id, session.csrfSecret);
    res.cookie(cookies_1.CUSTOMER_SESSION_COOKIE, rawToken, (0, cookies_1.buildCookieOptions)(ttlMs, req));
    res.setHeader('x-csrf-token', csrfToken);
    return { session, rawToken, csrfToken };
}
async function rotateCustomerSession(req, res, customerId, oldRawSid, rememberMe = true) {
    if (oldRawSid) {
        await prisma_1.prisma.customerSession
            .updateMany({
            where: { tokenHash: (0, jwt_1.hashToken)(oldRawSid), revokedAt: null },
            data: { revokedAt: new Date() },
        })
            .catch(() => undefined);
    }
    return createCustomerSession(req, res, customerId, rememberMe);
}
async function validateCustomerSession(rawSid) {
    const tokenHash = (0, jwt_1.hashToken)(rawSid);
    const now = new Date();
    const session = await prisma_1.prisma.customerSession.findUnique({
        where: { tokenHash },
        include: {
            customer: {
                select: {
                    id: true,
                    fullName: true,
                    email: true,
                    phone: true,
                    emailVerified: true,
                    marketingConsent: true,
                    status: true,
                },
            },
        },
    });
    if (!session || session.revokedAt || session.expiresAt <= now) {
        return null;
    }
    if (!session.customer || session.customer.status !== 'ACTIVE') {
        return null;
    }
    // Throttle activity write to avoid hot-row contention on concurrent fetches
    if (now.getTime() - session.lastActivityAt.getTime() > ACTIVITY_TOUCH_THROTTLE_MS) {
        void prisma_1.prisma.customerSession
            .update({
            where: { id: session.id },
            data: { lastActivityAt: now },
        })
            .catch(() => undefined);
    }
    return {
        session: {
            id: session.id,
            csrfSecret: session.csrfSecret,
            expiresAt: session.expiresAt,
        },
        customer: session.customer,
    };
}
async function revokeCustomerSession(rawSid) {
    if (!rawSid)
        return;
    await prisma_1.prisma.customerSession.updateMany({
        where: { tokenHash: (0, jwt_1.hashToken)(rawSid), revokedAt: null },
        data: { revokedAt: new Date() },
    });
}
async function createGuestSession(req, res) {
    const rawToken = crypto_1.default.randomBytes(32).toString('hex');
    const csrfSecret = crypto_1.default.randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + GUEST_SESSION_TTL_MS);
    const session = await prisma_1.prisma.guestSession.create({
        data: {
            tokenHash: (0, jwt_1.hashToken)(rawToken),
            csrfSecret,
            userAgent: extractUserAgent(req),
            ipAddress: extractClientIp(req),
            lastActivityAt: new Date(),
            expiresAt,
        },
    });
    const csrfToken = computeSessionCsrfToken(session.id, session.csrfSecret);
    res.cookie(cookies_1.GUEST_SESSION_COOKIE, rawToken, (0, cookies_1.buildCookieOptions)(GUEST_SESSION_TTL_MS, req));
    res.setHeader('x-csrf-token', csrfToken);
    return { session, rawToken, csrfToken };
}
async function validateGuestSession(rawGsid) {
    if (!rawGsid)
        return null;
    const now = new Date();
    const session = await prisma_1.prisma.guestSession.findUnique({
        where: { tokenHash: (0, jwt_1.hashToken)(rawGsid) },
    });
    if (!session || session.revokedAt || session.consumedAt || session.expiresAt <= now) {
        return null;
    }
    if (now.getTime() - session.lastActivityAt.getTime() > ACTIVITY_TOUCH_THROTTLE_MS) {
        void prisma_1.prisma.guestSession
            .update({
            where: { id: session.id },
            data: { lastActivityAt: now },
        })
            .catch(() => undefined);
    }
    return session;
}
function issuePreAuthCsrfCookie(req, res) {
    const existingNonce = req.cookies?.[cookies_1.CSRF_NONCE_COOKIE];
    const nonce = existingNonce && existingNonce.length >= 16 ? existingNonce : crypto_1.default.randomBytes(24).toString('hex');
    if (!existingNonce || existingNonce !== nonce) {
        res.cookie(cookies_1.CSRF_NONCE_COOKIE, nonce, (0, cookies_1.buildCookieOptions)(24 * 60 * 60 * 1000, req));
    }
    const token = computePreAuthCsrfToken(nonce);
    res.setHeader('x-csrf-token', token);
    return token;
}
/**
 * Atomically merges one specific GuestSession's active cart into an authenticated customer's cart.
 * Strictly idempotent: claiming GuestSession.consumedAt guarantees repeated calls/retries never double quantities.
 */
async function mergeGuestSessionCartAtomically(guestSessionId, customerId) {
    if (!guestSessionId) {
        const existingCart = await prisma_1.prisma.cart.findUnique({ where: { customerId }, select: { id: true } });
        return { mergedCount: 0, customerCartId: existingCart?.id ?? null };
    }
    return prisma_1.prisma.$transaction(async (tx) => {
        const now = new Date();
        // Atomic single-winner claim prevents duplicate merges under concurrent logins/retries
        const claim = await tx.guestSession.updateMany({
            where: {
                id: guestSessionId,
                consumedAt: null,
                revokedAt: null,
                expiresAt: { gt: now },
            },
            data: {
                consumedAt: now,
                consumedByCustomerId: customerId,
            },
        });
        let customerCart = await tx.cart.findUnique({
            where: { customerId },
            include: { items: true },
        });
        if (claim.count !== 1) {
            return { mergedCount: 0, customerCartId: customerCart?.id ?? null };
        }
        const guestCart = await tx.cart.findFirst({
            where: { guestSessionId, status: 'ACTIVE' },
            include: { items: { include: { variant: true } } },
        });
        if (!guestCart || guestCart.items.length === 0) {
            if (guestCart) {
                await tx.cart.update({
                    where: { id: guestCart.id },
                    data: { status: 'CONSUMED', mergedAt: now },
                });
            }
            return { mergedCount: 0, customerCartId: customerCart?.id ?? null };
        }
        if (!customerCart) {
            customerCart = await tx.cart.create({
                data: { customerId, status: 'ACTIVE', couponCode: guestCart.couponCode },
                include: { items: true },
            });
        }
        else if (!customerCart.couponCode && guestCart.couponCode) {
            await tx.cart.update({
                where: { id: customerCart.id },
                data: { couponCode: guestCart.couponCode },
            });
        }
        const existingMap = new Map(customerCart.items.map((ci) => [`${ci.variantId}:${ci.isSubscription}`, ci]));
        let mergedCount = 0;
        for (const item of guestCart.items) {
            if (!item.variant || !item.variant.isAvailable || item.variant.stockQuantity <= 0) {
                continue;
            }
            const key = `${item.variantId}:${item.isSubscription}`;
            const existing = existingMap.get(key);
            const maxStock = item.variant.stockQuantity;
            if (existing) {
                const combinedQty = Math.min(existing.quantity + item.quantity, maxStock);
                await tx.cartItem.update({
                    where: { id: existing.id },
                    data: { quantity: combinedQty },
                });
                mergedCount += 1;
            }
            else {
                const cappedQty = Math.min(item.quantity, maxStock);
                const created = await tx.cartItem.create({
                    data: {
                        cartId: customerCart.id,
                        variantId: item.variantId,
                        quantity: cappedQty,
                        isSubscription: item.isSubscription,
                        frequencyWeeks: item.frequencyWeeks,
                    },
                });
                existingMap.set(key, created);
                mergedCount += 1;
            }
        }
        await tx.cartItem.deleteMany({ where: { cartId: guestCart.id } });
        await tx.cart.update({
            where: { id: guestCart.id },
            data: {
                status: 'MERGED',
                mergedIntoCartId: customerCart.id,
                mergedAt: now,
            },
        });
        return { mergedCount, customerCartId: customerCart.id };
    }, { maxWait: 10000, timeout: 25000 });
}
/** Ensures existing guest cart helper clears guest cookie cleanly on login/merge. */
function clearMergedGuestCookie(res, req) {
    (0, cookies_1.clearGuestSessionCookies)(res, req);
}
