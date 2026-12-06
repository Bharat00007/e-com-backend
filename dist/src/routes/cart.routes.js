"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const prisma_1 = require("../config/prisma");
const auth_1 = require("../middleware/auth");
const validate_1 = require("../middleware/validate");
const schemas_1 = require("../validators/schemas");
const errors_1 = require("../utils/errors");
const cartCalculator_1 = require("../services/cartCalculator");
const sessionService_1 = require("../services/sessionService");
const cookies_1 = require("../utils/cookies");
const EMPTY_CART_RESPONSE = {
    id: null,
    couponCode: null,
    items: [],
    totals: {
        subtotal: 0,
        subscriptionDiscount: 0,
        couponDiscount: 0,
        shippingCharge: 0,
        taxAmount: 0,
        totalAmount: 0,
        totalSavings: 0,
    },
};
const router = (0, express_1.Router)();
router.use(auth_1.optionalCustomerAuth);
const idempotencyCache = new Map();
function getCachedOp(ownerKey, key) {
    if (!key)
        return null;
    const scopedKey = `${ownerKey}:${key}`;
    const entry = idempotencyCache.get(scopedKey);
    if (entry && Date.now() - entry.timestamp < 15000) {
        return entry.data;
    }
    if (entry)
        idempotencyCache.delete(scopedKey);
    return null;
}
function setCachedOp(ownerKey, key, data) {
    if (!key)
        return;
    idempotencyCache.set(`${ownerKey}:${key}`, { timestamp: Date.now(), data });
    if (idempotencyCache.size > 2000) {
        const now = Date.now();
        for (const [k, v] of idempotencyCache.entries()) {
            if (now - v.timestamp > 15000)
                idempotencyCache.delete(k);
        }
    }
}
async function resolveCart(req, res, createIfMissing) {
    // 1. Authenticated customer cart (strictly bound to req.customer.id)
    if (req.customer) {
        let cart = await prisma_1.prisma.cart.findUnique({ where: { customerId: req.customer.id } });
        if (!cart && createIfMissing) {
            cart = await prisma_1.prisma.cart.create({ data: { customerId: req.customer.id, status: 'ACTIVE' } });
        }
        else if (cart && cart.status !== 'ACTIVE') {
            cart = await prisma_1.prisma.cart.update({ where: { id: cart.id }, data: { status: 'ACTIVE' } });
        }
        return cart;
    }
    // 2. Guest cart (strictly bound to server-issued HttpOnly `gsid` PostgreSQL GuestSession)
    let guestSession = req.guestSession ?? (await (0, sessionService_1.validateGuestSession)(req.cookies?.[cookies_1.GUEST_SESSION_COOKIE]));
    if (!guestSession) {
        if (!createIfMissing)
            return null;
        const created = await (0, sessionService_1.createGuestSession)(req, res);
        guestSession = { id: created.session.id, csrfSecret: created.session.csrfSecret };
        req.guestSession = guestSession;
    }
    else {
        const csrfToken = (0, sessionService_1.computeSessionCsrfToken)(guestSession.id, guestSession.csrfSecret);
        res.setHeader('x-csrf-token', csrfToken);
    }
    let cart = await prisma_1.prisma.cart.findFirst({
        where: { guestSessionId: guestSession.id, status: 'ACTIVE' },
    });
    if (!cart && createIfMissing) {
        cart = await prisma_1.prisma.cart.create({
            data: {
                guestSessionId: guestSession.id,
                status: 'ACTIVE',
            },
        });
    }
    return cart;
}
async function formatCartResponse(cartId) {
    const cart = await prisma_1.prisma.cart.findUniqueOrThrow({
        where: { id: cartId },
        include: {
            items: {
                include: {
                    variant: {
                        include: {
                            product: { include: { images: { where: { isPrimary: true } } } },
                        },
                    },
                },
                orderBy: { createdAt: 'asc' },
            },
        },
    });
    const coupon = cart.couponCode
        ? await prisma_1.prisma.coupon.findUnique({ where: { code: cart.couponCode } })
        : null;
    const totals = (0, cartCalculator_1.calculateCartTotals)(cart.items.map((i) => ({
        unitPrice: i.variant.salePrice ?? i.variant.price,
        quantity: i.quantity,
        isSubscription: i.isSubscription,
        subscriptionDiscountPercent: i.variant.product.subscriptionDiscountPercent,
    })), { coupon });
    return {
        id: cart.id,
        couponCode: cart.couponCode,
        items: cart.items,
        totals,
    };
}
router.get('/', async (req, res) => {
    const cart = await resolveCart(req, res, false);
    if (!cart) {
        res.json({ success: true, data: EMPTY_CART_RESPONSE });
        return;
    }
    const formatted = await formatCartResponse(cart.id);
    res.json({ success: true, data: formatted });
});
router.post('/items', (0, validate_1.validate)(schemas_1.cartAddSchema), async (req, res) => {
    const cart = (await resolveCart(req, res, true));
    const ownerKey = req.customer ? `c:${req.customer.id}` : `g:${cart.id}`;
    const idempotencyKey = req.headers['x-idempotency-key'] ||
        req.body.idempotencyKey;
    const cached = getCachedOp(ownerKey, idempotencyKey);
    if (cached) {
        return res.status(200).json({ success: true, data: cached, idempotent: true });
    }
    const { variantId, quantity, isSubscription, frequencyWeeks } = req.body;
    const variant = await prisma_1.prisma.productVariant.findUnique({
        where: { id: variantId },
        include: { product: { select: { id: true, status: true, isPurchasable: true, name: true } } },
    });
    if (!variant) {
        throw new errors_1.NotFoundError('Product variant not available');
    }
    if (variant.product.status !== 'ACTIVE' || !variant.product.isPurchasable) {
        throw new errors_1.BadRequestError(`${variant.product.name} is Coming Soon and is not yet available for purchase`);
    }
    if (!variant.isAvailable || variant.price <= 0) {
        throw new errors_1.BadRequestError('Product variant is not available for purchase');
    }
    if (variant.stockQuantity < quantity) {
        throw new errors_1.BadRequestError(`Only ${variant.stockQuantity} units available in stock`);
    }
    const existing = await prisma_1.prisma.cartItem.findUnique({
        where: {
            cartId_variantId_isSubscription: {
                cartId: cart.id,
                variantId,
                isSubscription: Boolean(isSubscription),
            },
        },
    });
    if (existing) {
        const combinedQty = existing.quantity + quantity;
        if (combinedQty > variant.stockQuantity) {
            throw new errors_1.BadRequestError(`Only ${variant.stockQuantity} units available in stock`);
        }
        await prisma_1.prisma.cartItem.update({
            where: { id: existing.id },
            data: { quantity: combinedQty, frequencyWeeks },
        });
    }
    else {
        await prisma_1.prisma.cartItem.create({
            data: {
                cartId: cart.id,
                variantId,
                quantity,
                isSubscription: Boolean(isSubscription),
                frequencyWeeks,
            },
        });
    }
    const formatted = await formatCartResponse(cart.id);
    setCachedOp(ownerKey, idempotencyKey, formatted);
    res.status(201).json({ success: true, data: formatted });
});
router.patch('/items/:itemId', (0, validate_1.validate)(schemas_1.cartUpdateSchema), async (req, res) => {
    const itemId = String(req.params.itemId);
    const cart = await resolveCart(req, res, false);
    if (!cart)
        throw new errors_1.NotFoundError('Cart item not found');
    const item = await prisma_1.prisma.cartItem.findFirst({
        where: {
            cartId: cart.id,
            OR: [{ id: itemId }, { variantId: itemId }],
        },
        include: { variant: true },
    });
    if (!item)
        throw new errors_1.NotFoundError('Cart item not found');
    if (req.body.quantity !== undefined && req.body.quantity <= 0) {
        await prisma_1.prisma.cartItem.delete({ where: { id: item.id } });
    }
    else {
        if (req.body.quantity !== undefined && req.body.quantity > item.variant.stockQuantity) {
            throw new errors_1.BadRequestError(`Only ${item.variant.stockQuantity} units available in stock`);
        }
        await prisma_1.prisma.cartItem.update({ where: { id: item.id }, data: req.body });
    }
    const formatted = await formatCartResponse(cart.id);
    res.json({ success: true, data: formatted });
});
router.delete('/items/:itemId', async (req, res) => {
    const itemId = String(req.params.itemId);
    const cart = await resolveCart(req, res, false);
    if (!cart) {
        res.json({ success: true, data: EMPTY_CART_RESPONSE });
        return;
    }
    await prisma_1.prisma.cartItem.deleteMany({
        where: {
            cartId: cart.id,
            OR: [{ id: itemId }, { variantId: itemId }],
        },
    });
    const formatted = await formatCartResponse(cart.id);
    res.json({ success: true, data: formatted });
});
router.delete('/', async (req, res) => {
    const cart = await resolveCart(req, res, false);
    if (!cart) {
        res.json({ success: true, data: EMPTY_CART_RESPONSE });
        return;
    }
    await prisma_1.prisma.cartItem.deleteMany({ where: { cartId: cart.id } });
    await prisma_1.prisma.cart.update({ where: { id: cart.id }, data: { couponCode: null } });
    const formatted = await formatCartResponse(cart.id);
    res.json({ success: true, data: formatted });
});
router.post('/coupon', async (req, res) => {
    const { code } = req.body;
    const cart = (await resolveCart(req, res, true));
    if (!code) {
        await prisma_1.prisma.cart.update({ where: { id: cart.id }, data: { couponCode: null } });
        return res.json({ success: true, data: await formatCartResponse(cart.id) });
    }
    const coupon = await prisma_1.prisma.coupon.findUnique({ where: { code: code.trim().toUpperCase() } });
    if (!coupon || !coupon.isActive) {
        throw new errors_1.BadRequestError('Invalid or expired coupon code');
    }
    await prisma_1.prisma.cart.update({ where: { id: cart.id }, data: { couponCode: coupon.code } });
    res.json({ success: true, data: await formatCartResponse(cart.id) });
});
/**
 * Idempotent Guest-to-Customer Cart Merge endpoint.
 * Merges ONLY the verified GuestSession (`gsid` HttpOnly cookie) into the authenticated customer's cart.
 * Never trusts client-submitted guest IDs or client-submitted item arrays.
 */
router.post('/merge', auth_1.requireCustomerAuth, async (req, res) => {
    const customerId = req.customer.id;
    const gsidCookie = req.cookies?.[cookies_1.GUEST_SESSION_COOKIE];
    const guestSession = gsidCookie ? await (0, sessionService_1.validateGuestSession)(gsidCookie) : null;
    const mergeResult = await (0, sessionService_1.mergeGuestSessionCartAtomically)(guestSession?.id, customerId);
    (0, sessionService_1.clearMergedGuestCookie)(res, req);
    if (!mergeResult.customerCartId) {
        const customerCart = await prisma_1.prisma.cart.findUnique({ where: { customerId } });
        if (!customerCart) {
            res.json({
                success: true,
                data: { ...EMPTY_CART_RESPONSE, mergedCount: 0 },
            });
            return;
        }
        const formatted = await formatCartResponse(customerCart.id);
        res.json({
            success: true,
            data: { ...formatted, mergedCount: mergeResult.mergedCount },
        });
        return;
    }
    const formatted = await formatCartResponse(mergeResult.customerCartId);
    res.json({
        success: true,
        data: {
            ...formatted,
            mergedCount: mergeResult.mergedCount,
        },
    });
});
exports.default = router;
