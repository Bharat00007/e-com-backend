"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const multer_1 = __importDefault(require("multer"));
const zod_1 = require("zod");
const prisma_1 = require("../config/prisma");
const auth_1 = require("../middleware/auth");
const validate_1 = require("../middleware/validate");
const schemas_1 = require("../validators/schemas");
const storageProvider_1 = require("../services/storageProvider");
const r2MediaService_1 = require("../services/r2MediaService");
const ekartService_1 = require("../services/ekartService");
const shipmentSyncService_1 = require("../services/shipmentSyncService");
const refundService_1 = require("../services/refundService");
const errors_1 = require("../utils/errors");
const shippingProvider_1 = require("../services/shippingProvider");
const weightCalculator_1 = require("../services/weightCalculator");
const router = (0, express_1.Router)();
const upload = (0, multer_1.default)({ storage: multer_1.default.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
// All routes in /admin require an authenticated admin
router.use(auth_1.requireAdminAuth);
async function logAdminAction(req, action, entityType, entityId, metadata) {
    await prisma_1.prisma.auditLog.create({
        data: {
            adminId: req.admin.id,
            action,
            entityType,
            entityId: entityId ?? null,
            metadata: (metadata ?? {}),
            ipAddress: req.ip ?? null,
        },
    });
}
// ==========================================
// ADMIN PROFILE & SESSION
// ==========================================
router.get('/me', async (req, res) => {
    res.json({
        success: true,
        data: {
            id: req.admin.id,
            fullName: req.admin.fullName,
            email: req.admin.email,
            role: req.admin.role,
            permissions: req.admin.permissions,
        },
    });
});
// ==========================================
// DASHBOARD OVERVIEW & ANALYTICS (PHASE 3)
// ==========================================
function getPeriodFilter(period) {
    const now = new Date();
    if (period === 'today') {
        const start = new Date(now);
        start.setHours(0, 0, 0, 0);
        return { gte: start };
    }
    if (period === '7d') {
        const d = new Date(now);
        d.setDate(d.getDate() - 7);
        d.setHours(0, 0, 0, 0);
        return { gte: d };
    }
    if (period === '30d') {
        const d = new Date(now);
        d.setDate(d.getDate() - 30);
        d.setHours(0, 0, 0, 0);
        return { gte: d };
    }
    if (period === 'this_month') {
        const start = new Date(now.getFullYear(), now.getMonth(), 1);
        start.setHours(0, 0, 0, 0);
        return { gte: start };
    }
    return {};
}
router.get('/dashboard/summary', async (req, res) => {
    const period = req.query.period || 'all';
    const periodFilter = getPeriodFilter(period);
    const orderDateWhere = periodFilter.gte ? { createdAt: { gte: periodFilter.gte } } : {};
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    // Sequential execution to cleanly reuse the single connection pool socket
    const orderStatusCounts = await prisma_1.prisma.order.groupBy({
        by: ['status'],
        where: { isArchived: false, ...orderDateWhere },
        _count: { id: true },
    });
    const productStatusCounts = await prisma_1.prisma.product.groupBy({
        by: ['status'],
        _count: { id: true },
    });
    const ordersToday = await prisma_1.prisma.order.count({
        where: { isArchived: false, createdAt: { gte: startOfDay } },
    });
    const totalCustomers = await prisma_1.prisma.customer.count();
    const variants = await prisma_1.prisma.productVariant.findMany({
        select: { stockQuantity: true },
    });
    const nonCancelledOrders = await prisma_1.prisma.order.findMany({
        where: {
            isArchived: false,
            status: { notIn: ['CANCELLED', 'REFUNDED'] },
            ...orderDateWhere,
        },
        select: {
            id: true,
            totalAmount: true,
            paymentMethod: true,
            paymentStatus: true,
            payments: {
                where: { status: 'CAPTURED' },
                select: { amount: true },
            },
        },
    });
    const capturedPaymentsSum = await prisma_1.prisma.payment.aggregate({
        where: {
            status: 'CAPTURED',
            ...(periodFilter.gte ? { paidAt: { gte: periodFilter.gte } } : {}),
            order: {
                status: { notIn: ['CANCELLED', 'REFUNDED'] },
            },
        },
        _sum: { amount: true },
    });
    // Order status mapping
    const orderStatusMap = {};
    for (const group of orderStatusCounts) {
        orderStatusMap[group.status] = group._count.id;
    }
    const totalOrders = Object.values(orderStatusMap).reduce((a, b) => a + b, 0);
    const pendingOrders = orderStatusMap['PENDING'] || 0;
    const processingOrders = (orderStatusMap['CONFIRMED'] || 0) + (orderStatusMap['PACKED'] || 0);
    const shippedOrders = (orderStatusMap['SHIPPED'] || 0) + (orderStatusMap['OUT_FOR_DELIVERY'] || 0);
    const deliveredOrders = orderStatusMap['DELIVERED'] || 0;
    const cancelledOrders = orderStatusMap['CANCELLED'] || 0;
    // Product status mapping
    const productStatusMap = {};
    for (const group of productStatusCounts) {
        productStatusMap[group.status] = group._count.id;
    }
    const totalProducts = Object.values(productStatusMap).reduce((a, b) => a + b, 0);
    const activeProducts = productStatusMap['ACTIVE'] || 0;
    const draftProducts = productStatusMap['DRAFT'] || 0;
    const archivedProducts = productStatusMap['ARCHIVED'] || 0;
    // Inventory stats: low-stock threshold = 5
    let lowStockCount = 0;
    let outOfStockCount = 0;
    for (const v of variants) {
        if (v.stockQuantity === 0) {
            outOfStockCount++;
        }
        else if (v.stockQuantity <= 5) {
            lowStockCount++;
        }
    }
    // Authoritative financial metrics (in whole rupees INR)
    // Total Order Value: Sum of all non-cancelled, non-refunded orders in the period
    const totalOrderValue = nonCancelledOrders.reduce((sum, o) => sum + o.totalAmount, 0);
    // Collected Revenue: Sum of confirmed settled payments (online captures + confirmed COD collections)
    const collectedRevenue = capturedPaymentsSum._sum.amount || 0;
    // Pending COD Collections: Total unpaid liability across non-cancelled COD orders (totalAmount - already collected)
    const pendingCodRevenue = nonCancelledOrders
        .filter((o) => o.paymentMethod === 'COD')
        .reduce((sum, o) => {
        const alreadyCollected = o.payments.reduce((pSum, p) => pSum + p.amount, 0);
        return sum + Math.max(0, o.totalAmount - alreadyCollected);
    }, 0);
    // Collected COD Revenue: Total verified COD cash collections
    const collectedCodRevenue = nonCancelledOrders
        .filter((o) => o.paymentMethod === 'COD')
        .reduce((sum, o) => {
        return sum + o.payments.reduce((pSum, p) => pSum + p.amount, 0);
    }, 0);
    res.json({
        success: true,
        data: {
            period,
            orders: {
                total: totalOrders,
                today: ordersToday,
                pending: pendingOrders,
                processing: processingOrders,
                shipped: shippedOrders,
                delivered: deliveredOrders,
                cancelled: cancelledOrders,
            },
            products: {
                total: totalProducts,
                active: activeProducts,
                draft: draftProducts,
                archived: archivedProducts,
                lowStock: lowStockCount,
                outOfStock: outOfStockCount,
            },
            customers: {
                total: totalCustomers,
            },
            revenue: {
                totalOrderValue,
                collectedRevenue,
                pendingCodRevenue,
                collectedCodRevenue,
            },
        },
    });
});
router.get('/dashboard/analytics', async (req, res) => {
    const period = req.query.period || '30d';
    const periodFilter = getPeriodFilter(period === 'all' ? '30d' : period);
    const cutoffDate = periodFilter.gte || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const ordersInPeriod = await prisma_1.prisma.order.findMany({
        where: { isArchived: false, createdAt: { gte: cutoffDate } },
        select: {
            id: true,
            createdAt: true,
            totalAmount: true,
            status: true,
            paymentStatus: true,
            paymentMethod: true,
        },
        orderBy: { createdAt: 'asc' },
    });
    const orderItems = await prisma_1.prisma.orderItem.findMany({
        where: {
            order: {
                status: { notIn: ['CANCELLED', 'REFUNDED'] },
                createdAt: { gte: cutoffDate },
            },
        },
        select: {
            productName: true,
            quantity: true,
            lineTotal: true,
        },
        take: 500,
    });
    const categoriesWithCounts = await prisma_1.prisma.category.findMany({
        select: {
            id: true,
            name: true,
            slug: true,
            _count: { select: { products: true } },
        },
    });
    // Aggregate daily sales
    const daysCount = period === '7d' ? 7 : period === 'today' ? 1 : 30;
    const salesByDayMap = {};
    for (let i = daysCount - 1; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const key = d.toISOString().split('T')[0];
        salesByDayMap[key] = { date: key, orders: 0, revenue: 0 };
    }
    for (const order of ordersInPeriod) {
        const key = order.createdAt.toISOString().split('T')[0];
        if (salesByDayMap[key]) {
            salesByDayMap[key].orders++;
            if (order.status !== 'CANCELLED' && order.status !== 'REFUNDED') {
                salesByDayMap[key].revenue += order.totalAmount;
            }
        }
    }
    const salesTrend = Object.values(salesByDayMap);
    // Top products calculation
    const productSalesMap = {};
    for (const item of orderItems) {
        if (!productSalesMap[item.productName]) {
            productSalesMap[item.productName] = {
                name: item.productName,
                unitsSold: 0,
                totalRevenue: 0,
            };
        }
        productSalesMap[item.productName].unitsSold += item.quantity;
        productSalesMap[item.productName].totalRevenue += item.lineTotal;
    }
    const topProducts = Object.values(productSalesMap)
        .sort((a, b) => b.unitsSold - a.unitsSold)
        .slice(0, 5);
    res.json({
        success: true,
        data: {
            period,
            salesTrend,
            topProducts,
            categories: categoriesWithCounts.map((c) => ({
                id: c.id,
                name: c.name,
                slug: c.slug,
                productCount: c._count.products,
            })),
        },
    });
});
router.get('/dashboard/recent-orders', async (_req, res) => {
    const orders = await prisma_1.prisma.order.findMany({
        take: 10,
        orderBy: { createdAt: 'desc' },
        select: {
            id: true,
            orderNumber: true,
            customerNameSnapshot: true,
            customerEmailSnapshot: true,
            totalAmount: true,
            status: true,
            paymentMethod: true,
            paymentStatus: true,
            createdAt: true,
            _count: { select: { items: true } },
        },
    });
    res.json({
        success: true,
        data: orders.map((o) => ({
            id: o.id,
            orderNumber: o.orderNumber,
            customerName: o.customerNameSnapshot,
            customerEmail: o.customerEmailSnapshot,
            totalAmount: o.totalAmount,
            status: o.status,
            paymentMethod: o.paymentMethod,
            paymentStatus: o.paymentStatus,
            createdAt: o.createdAt,
            itemCount: o._count.items,
        })),
    });
});
// ==========================================
// PRODUCT CATALOG MANAGEMENT (PHASE 4)
// ==========================================
router.get('/products', async (req, res) => {
    const { search, category, status, petCategory, lowStock, page = '1', limit = '20', sort = 'newest', } = req.query;
    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(100, Math.max(1, Number(limit) || 20));
    const skip = (pageNum - 1) * limitNum;
    const where = {};
    if (status && status !== 'ALL') {
        if (['DRAFT', 'ACTIVE', 'ARCHIVED'].includes(status.toUpperCase())) {
            where.status = status.toUpperCase();
        }
    }
    if (search?.trim()) {
        where.OR = [
            { name: { contains: search.trim(), mode: 'insensitive' } },
            { slug: { contains: search.trim(), mode: 'insensitive' } },
            { subtitle: { contains: search.trim(), mode: 'insensitive' } },
            { description: { contains: search.trim(), mode: 'insensitive' } },
            { variants: { some: { sku: { contains: search.trim(), mode: 'insensitive' } } } },
        ];
    }
    if (category && category !== 'ALL') {
        where.category = { slug: category };
    }
    if (petCategory && ['CATS', 'DOGS', 'BOTH'].includes(petCategory.toUpperCase())) {
        where.petCategory = petCategory.toUpperCase();
    }
    if (lowStock === 'true') {
        where.variants = {
            some: {
                stockQuantity: { lte: 5 },
            },
        };
    }
    let orderBy = { createdAt: 'desc' };
    if (sort === 'name')
        orderBy = { name: 'asc' };
    if (sort === 'oldest')
        orderBy = { createdAt: 'asc' };
    const [products, total] = await Promise.all([
        prisma_1.prisma.product.findMany({
            where,
            include: {
                category: true,
                images: { orderBy: { sortOrder: 'asc' } },
                variants: { orderBy: { price: 'asc' } },
            },
            orderBy,
            skip,
            take: limitNum,
        }),
        prisma_1.prisma.product.count({ where }),
    ]);
    const totalPages = Math.max(1, Math.ceil(total / limitNum));
    const hasNextPage = pageNum < totalPages;
    const hasPreviousPage = pageNum > 1;
    res.json({
        success: true,
        data: products,
        items: products,
        meta: {
            page: pageNum,
            limit: limitNum,
            total,
            totalItems: total,
            totalPages,
            hasNextPage,
            hasPreviousPage,
        },
        pagination: {
            page: pageNum,
            limit: limitNum,
            totalItems: total,
            totalPages,
            hasNextPage,
            hasPreviousPage,
        },
    });
});
router.get('/products/:id', async (req, res) => {
    const id = String(req.params.id);
    const product = await prisma_1.prisma.product.findFirst({
        where: { OR: [{ id }, { slug: id }] },
        include: {
            category: true,
            images: { orderBy: { sortOrder: 'asc' } },
            variants: { orderBy: { price: 'asc' } },
            _count: { select: { reviews: true } },
        },
    });
    if (!product)
        throw new errors_1.NotFoundError('Product not found');
    res.json({ success: true, data: product });
});
router.post('/products', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), (0, validate_1.validate)(schemas_1.adminProductSchema), async (req, res) => {
    const { variants, ...productData } = req.body;
    const baseSlug = (productData.slug ||
        productData.name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/(^-|-$)+/g, '')).trim();
    let finalSlug = baseSlug;
    if (productData.slug) {
        // User explicitly specified a slug: check for duplicate
        const existingSlug = await prisma_1.prisma.product.findUnique({ where: { slug: productData.slug } });
        if (existingSlug) {
            throw new errors_1.BadRequestError(`Product with slug "${productData.slug}" already exists`);
        }
    }
    else {
        // Slug was auto-generated: ensure uniqueness automatically
        let counter = 1;
        while (await prisma_1.prisma.product.findUnique({ where: { slug: finalSlug } })) {
            finalSlug = `${baseSlug}-${counter}`;
            counter++;
        }
    }
    const shortName = (productData.shortName || productData.name).trim();
    const kicker = (productData.kicker || 'Natural Pet Care').trim();
    const subtitle = (productData.subtitle ?? '').trim();
    const product = await prisma_1.prisma.product.create({
        data: {
            ...productData,
            slug: finalSlug,
            shortName,
            kicker,
            subtitle,
            status: productData.status || 'ACTIVE',
            variants: {
                create: variants.map((v, idx) => {
                    const safePack = String(v.packSizeLabel || 'STD').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
                    const randomCode = Math.random().toString(36).substring(2, 6).toUpperCase();
                    const sku = v.sku && String(v.sku).trim().length >= 2
                        ? String(v.sku).trim()
                        : `SNC-${finalSlug.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toUpperCase()}-${safePack}-${randomCode}-${idx + 1}`;
                    return {
                        sku,
                        packSizeLabel: String(v.packSizeLabel || 'Standard').trim(),
                        volumeMl: v.volumeMl ?? null,
                        weightGrams: v.weightGrams ?? null,
                        shippingWeightGrams: v.shippingWeightGrams ?? null,
                        packagingWeightGrams: typeof v.packagingWeightGrams === 'number' ? v.packagingWeightGrams : 0,
                        weightStatus: v.weightStatus === 'VERIFIED' ? 'VERIFIED' : 'ESTIMATED',
                        weightUpdatedAt: new Date(),
                        price: v.price,
                        salePrice: v.salePrice ?? null,
                        stockQuantity: v.stockQuantity ?? 0,
                        isAvailable: (Number(v.stockQuantity) || 0) > 0,
                        isDefault: idx === 0 || Boolean(v.isDefault),
                    };
                }),
            },
        },
        include: { variants: true, images: true, category: true },
    });
    await logAdminAction(req, 'CREATE_PRODUCT', 'Product', product.id, {
        slug: product.slug,
        name: product.name,
    });
    res.status(201).json({ success: true, data: product });
});
const bulkWeightUpdateSchema = zod_1.z.object({
    variants: zod_1.z.array(zod_1.z.object({
        variantId: zod_1.z.string().min(1),
        volumeMl: zod_1.z.number().int().positive().max(100000).nullable().optional(),
        weightGrams: zod_1.z.number().int().positive().max(100000).nullable().optional(),
        packagingWeightGrams: zod_1.z.number().int().min(0).max(50000).optional(),
        shippingWeightGrams: zod_1.z.number().int().positive().max(100000).nullable().optional(),
        weightStatus: zod_1.z.enum(['ESTIMATED', 'VERIFIED']).optional(),
    })).min(1).max(100),
});
router.patch('/products/bulk-weights', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), (0, validate_1.validate)(bulkWeightUpdateSchema), async (req, res) => {
    const { variants } = req.body;
    const now = new Date();
    const updated = await prisma_1.prisma.$transaction(variants.map((v) => prisma_1.prisma.productVariant.update({
        where: { id: v.variantId },
        data: {
            ...(v.volumeMl !== undefined ? { volumeMl: v.volumeMl } : {}),
            ...(v.weightGrams !== undefined ? { weightGrams: v.weightGrams } : {}),
            ...(v.packagingWeightGrams !== undefined ? { packagingWeightGrams: v.packagingWeightGrams } : {}),
            ...(v.shippingWeightGrams !== undefined ? { shippingWeightGrams: v.shippingWeightGrams } : {}),
            ...(v.weightStatus !== undefined ? { weightStatus: v.weightStatus } : {}),
            weightUpdatedAt: now,
        },
    })));
    await logAdminAction(req, 'BULK_UPDATE_WEIGHTS', 'ProductVariant', 'bulk', {
        count: updated.length,
    });
    res.json({ success: true, data: { updatedCount: updated.length, variants: updated } });
});
router.patch('/products/:id', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), (0, validate_1.validate)(schemas_1.adminProductUpdateSchema), async (req, res) => {
    const id = String(req.params.id);
    const existing = await prisma_1.prisma.product.findUnique({
        where: { id },
        include: { variants: true },
    });
    if (!existing)
        throw new errors_1.NotFoundError('Product not found');
    const { variants, ...productData } = req.body;
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        // If variants are provided, update them
        if (Array.isArray(variants)) {
            for (const v of variants) {
                if (v.id) {
                    await tx.productVariant.update({
                        where: { id: v.id },
                        data: {
                            sku: v.sku,
                            packSizeLabel: v.packSizeLabel,
                            ...(v.volumeMl !== undefined ? { volumeMl: v.volumeMl } : {}),
                            weightGrams: v.weightGrams ?? null,
                            ...(v.shippingWeightGrams !== undefined ? { shippingWeightGrams: v.shippingWeightGrams } : {}),
                            ...(v.packagingWeightGrams !== undefined ? { packagingWeightGrams: v.packagingWeightGrams } : {}),
                            ...(v.weightStatus !== undefined ? { weightStatus: v.weightStatus, weightUpdatedAt: new Date() } : {}),
                            price: v.price,
                            salePrice: v.salePrice ?? null,
                            stockQuantity: v.stockQuantity,
                            isAvailable: v.isAvailable ?? (v.stockQuantity > 0),
                            isDefault: v.isDefault ?? false,
                        },
                    });
                }
                else {
                    // New variant on existing product
                    await tx.productVariant.create({
                        data: {
                            productId: id,
                            sku: v.sku,
                            packSizeLabel: v.packSizeLabel,
                            volumeMl: v.volumeMl ?? null,
                            weightGrams: v.weightGrams ?? null,
                            shippingWeightGrams: v.shippingWeightGrams ?? null,
                            packagingWeightGrams: typeof v.packagingWeightGrams === 'number' ? v.packagingWeightGrams : 0,
                            weightStatus: v.weightStatus === 'VERIFIED' ? 'VERIFIED' : 'ESTIMATED',
                            weightUpdatedAt: new Date(),
                            price: v.price,
                            salePrice: v.salePrice ?? null,
                            stockQuantity: v.stockQuantity ?? 0,
                            isAvailable: (v.stockQuantity ?? 0) > 0,
                            isDefault: Boolean(v.isDefault),
                        },
                    });
                }
            }
        }
        return tx.product.update({
            where: { id },
            data: productData,
            include: { variants: true, images: true, category: true },
        });
    });
    await logAdminAction(req, 'UPDATE_PRODUCT', 'Product', updated.id, {
        name: updated.name,
        status: updated.status,
    });
    res.json({ success: true, data: updated });
});
router.post('/orders/:id/cancel', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const initiateRefund = req.body?.initiateRefund !== false;
    const result = await (0, refundService_1.cancelOrderAndInitiateRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
        initiateRefund,
    });
    await logAdminAction(req, 'CANCEL_ORDER_AND_REFUND', 'Order', orderId, {
        reason,
        initiateRefund,
        refundId: result.refund?.id || null,
        razorpayRefundId: result.refund?.razorpayRefundId || null,
    });
    res.json({ success: true, data: result });
});
router.post('/orders/:id/refund', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const refund = await (0, refundService_1.initiateOrderRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
    });
    await logAdminAction(req, 'INITIATE_RAZORPAY_REFUND', 'Refund', refund.id, {
        orderId,
        razorpayRefundId: refund.razorpayRefundId,
        amount: refund.amount,
        status: refund.status,
    });
    res.json({ success: true, data: refund });
});
router.post('/orders/:id/refund/sync', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const refund = await (0, refundService_1.syncRefundStatusForOrder)(orderId);
    res.json({ success: true, data: refund });
});
router.post('/products/:id/publish', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), async (req, res) => {
    const id = String(req.params.id);
    const updated = await prisma_1.prisma.product.update({
        where: { id },
        data: { status: 'ACTIVE' },
        include: { variants: true, images: true, category: true },
    });
    await logAdminAction(req, 'PUBLISH_PRODUCT', 'Product', updated.id);
    res.json({ success: true, data: updated });
});
router.post('/orders/:id/cancel', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const initiateRefund = req.body?.initiateRefund !== false;
    const result = await (0, refundService_1.cancelOrderAndInitiateRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
        initiateRefund,
    });
    await logAdminAction(req, 'CANCEL_ORDER_AND_REFUND', 'Order', orderId, {
        reason,
        initiateRefund,
        refundId: result.refund?.id || null,
        razorpayRefundId: result.refund?.razorpayRefundId || null,
    });
    res.json({ success: true, data: result });
});
router.post('/orders/:id/refund', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const refund = await (0, refundService_1.initiateOrderRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
    });
    await logAdminAction(req, 'INITIATE_RAZORPAY_REFUND', 'Refund', refund.id, {
        orderId,
        razorpayRefundId: refund.razorpayRefundId,
        amount: refund.amount,
        status: refund.status,
    });
    res.json({ success: true, data: refund });
});
router.post('/orders/:id/refund/sync', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const refund = await (0, refundService_1.syncRefundStatusForOrder)(orderId);
    res.json({ success: true, data: refund });
});
router.post('/products/:id/unpublish', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), async (req, res) => {
    const id = String(req.params.id);
    const updated = await prisma_1.prisma.product.update({
        where: { id },
        data: { status: 'DRAFT' },
        include: { variants: true, images: true, category: true },
    });
    await logAdminAction(req, 'UNPUBLISH_PRODUCT', 'Product', updated.id);
    res.json({ success: true, data: updated });
});
router.post('/orders/:id/cancel', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const initiateRefund = req.body?.initiateRefund !== false;
    const result = await (0, refundService_1.cancelOrderAndInitiateRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
        initiateRefund,
    });
    await logAdminAction(req, 'CANCEL_ORDER_AND_REFUND', 'Order', orderId, {
        reason,
        initiateRefund,
        refundId: result.refund?.id || null,
        razorpayRefundId: result.refund?.razorpayRefundId || null,
    });
    res.json({ success: true, data: result });
});
router.post('/orders/:id/refund', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const refund = await (0, refundService_1.initiateOrderRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
    });
    await logAdminAction(req, 'INITIATE_RAZORPAY_REFUND', 'Refund', refund.id, {
        orderId,
        razorpayRefundId: refund.razorpayRefundId,
        amount: refund.amount,
        status: refund.status,
    });
    res.json({ success: true, data: refund });
});
router.post('/orders/:id/refund/sync', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const refund = await (0, refundService_1.syncRefundStatusForOrder)(orderId);
    res.json({ success: true, data: refund });
});
router.post('/products/:id/archive', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), async (req, res) => {
    const id = String(req.params.id);
    const updated = await prisma_1.prisma.product.update({
        where: { id },
        data: { status: 'ARCHIVED' },
        include: { variants: true, images: true, category: true },
    });
    await logAdminAction(req, 'ARCHIVE_PRODUCT', 'Product', updated.id);
    res.json({ success: true, data: updated });
});
router.post('/orders/:id/cancel', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const initiateRefund = req.body?.initiateRefund !== false;
    const result = await (0, refundService_1.cancelOrderAndInitiateRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
        initiateRefund,
    });
    await logAdminAction(req, 'CANCEL_ORDER_AND_REFUND', 'Order', orderId, {
        reason,
        initiateRefund,
        refundId: result.refund?.id || null,
        razorpayRefundId: result.refund?.razorpayRefundId || null,
    });
    res.json({ success: true, data: result });
});
router.post('/orders/:id/refund', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const refund = await (0, refundService_1.initiateOrderRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
    });
    await logAdminAction(req, 'INITIATE_RAZORPAY_REFUND', 'Refund', refund.id, {
        orderId,
        razorpayRefundId: refund.razorpayRefundId,
        amount: refund.amount,
        status: refund.status,
    });
    res.json({ success: true, data: refund });
});
router.post('/orders/:id/refund/sync', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const refund = await (0, refundService_1.syncRefundStatusForOrder)(orderId);
    res.json({ success: true, data: refund });
});
router.delete('/products/:id', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), async (req, res) => {
    const id = String(req.params.id);
    // Safe soft deletion -> status = ARCHIVED to preserve historical order snapshots
    const archived = await prisma_1.prisma.product.update({
        where: { id },
        data: { status: 'ARCHIVED' },
        include: { variants: true, images: true, category: true },
    });
    await logAdminAction(req, 'ARCHIVE_PRODUCT', 'Product', archived.id);
    res.json({ success: true, data: archived });
});
// ==========================================
// CLOUDFLARE R2 MEDIA UPLOAD & PRESIGNING
// ==========================================
router.post('/media/presign-upload', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), async (req, res) => {
    const { filename, mimeType, category = 'products', identifier = 'general' } = req.body;
    if (!filename || !mimeType) {
        throw new errors_1.BadRequestError('filename and mimeType are required');
    }
    const presigned = await r2MediaService_1.r2MediaService.generatePresignedUploadUrl(category, identifier, filename, mimeType);
    res.json({ success: true, data: presigned });
});
router.post('/media/upload-direct', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), upload.single('image'), async (req, res) => {
    if (!req.file)
        throw new errors_1.BadRequestError('No image file provided');
    const objectKeyQuery = req.query.objectKey ? String(req.query.objectKey) : undefined;
    const category = req.query.category || 'products';
    const identifier = req.query.identifier ? String(req.query.identifier) : 'upload';
    let result;
    if (objectKeyQuery) {
        // Validate file buffer
        r2MediaService_1.r2MediaService.validateFile(req.file.buffer, req.file.originalname, req.file.mimetype);
        result = r2MediaService_1.r2MediaService.saveToLocalFallback(req.file.buffer, objectKeyQuery, req.file.mimetype);
    }
    else {
        result = await r2MediaService_1.r2MediaService.uploadBuffer(req.file.buffer, req.file.originalname, req.file.mimetype, category, identifier);
    }
    res.json({ success: true, data: result });
});
router.post('/products/:id/images/confirm', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), async (req, res) => {
    const id = String(req.params.id);
    const { objectKey, publicUrl, altText, isPrimary } = req.body;
    if (!objectKey) {
        throw new errors_1.BadRequestError('objectKey is required to confirm an image upload');
    }
    const product = await prisma_1.prisma.product.findUnique({ where: { id } });
    if (!product)
        throw new errors_1.NotFoundError('Product not found');
    // Verify object exists in storage
    const verification = await r2MediaService_1.r2MediaService.verifyObject(objectKey);
    if (!verification.exists) {
        throw new errors_1.BadRequestError('Uploaded object could not be verified in media storage');
    }
    const resolvedUrl = publicUrl || r2MediaService_1.r2MediaService.resolvePublicUrl(objectKey);
    const currentCount = await prisma_1.prisma.productImage.count({ where: { productId: id } });
    if (isPrimary) {
        // Unset previous primary image
        await prisma_1.prisma.productImage.updateMany({
            where: { productId: id, isPrimary: true },
            data: { isPrimary: false },
        });
    }
    const image = await prisma_1.prisma.productImage.create({
        data: {
            productId: product.id,
            url: resolvedUrl,
            altText: altText || product.name,
            sortOrder: currentCount,
            isPrimary: isPrimary ?? currentCount === 0,
        },
    });
    await logAdminAction(req, 'CONFIRM_R2_IMAGE_UPLOAD', 'ProductImage', image.id, {
        objectKey,
        url: resolvedUrl,
        productId: id,
    });
    res.status(201).json({ success: true, data: image });
});
router.post('/products/:id/images', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), upload.single('image'), async (req, res) => {
    const id = String(req.params.id);
    const product = await prisma_1.prisma.product.findUnique({ where: { id } });
    if (!product)
        throw new errors_1.NotFoundError('Product not found');
    const stored = await (0, storageProvider_1.storeProductImage)(req.file, product.slug || id);
    const currentCount = await prisma_1.prisma.productImage.count({ where: { productId: id } });
    const image = await prisma_1.prisma.productImage.create({
        data: {
            productId: product.id,
            url: stored.url,
            altText: product.name,
            sortOrder: currentCount,
            isPrimary: currentCount === 0,
        },
    });
    await logAdminAction(req, 'UPLOAD_PRODUCT_IMAGE', 'ProductImage', image.id, {
        url: stored.url,
        productId: id,
    });
    res.status(201).json({ success: true, data: image });
});
router.put('/products/:id/images/reorder', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), async (req, res) => {
    const id = String(req.params.id);
    const { imageOrders } = req.body; // Array of { id: string, sortOrder: number, isPrimary?: boolean }
    if (!Array.isArray(imageOrders)) {
        throw new errors_1.BadRequestError('imageOrders must be an array');
    }
    const product = await prisma_1.prisma.product.findUnique({ where: { id } });
    if (!product)
        throw new errors_1.NotFoundError('Product not found');
    await prisma_1.prisma.$transaction(imageOrders.map((item) => prisma_1.prisma.productImage.updateMany({
        where: { id: item.id, productId: id },
        data: {
            sortOrder: item.sortOrder,
            ...(item.isPrimary !== undefined ? { isPrimary: item.isPrimary } : {}),
        },
    })));
    const updatedImages = await prisma_1.prisma.productImage.findMany({
        where: { productId: id },
        orderBy: { sortOrder: 'asc' },
    });
    await logAdminAction(req, 'REORDER_PRODUCT_IMAGES', 'Product', id, { imageCount: updatedImages.length });
    res.json({ success: true, data: updatedImages });
});
router.put('/products/:id/images/:imageId', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), async (req, res) => {
    const id = String(req.params.id);
    const imageId = String(req.params.imageId);
    const { altText, isPrimary, url } = req.body;
    const image = await prisma_1.prisma.productImage.findFirst({
        where: { id: imageId, productId: id },
    });
    if (!image)
        throw new errors_1.NotFoundError('Image not found');
    if (isPrimary) {
        await prisma_1.prisma.productImage.updateMany({
            where: { productId: id, isPrimary: true },
            data: { isPrimary: false },
        });
    }
    // If replacing image URL
    const oldUrl = image.url;
    const updated = await prisma_1.prisma.productImage.update({
        where: { id: imageId },
        data: {
            ...(altText !== undefined ? { altText } : {}),
            ...(isPrimary !== undefined ? { isPrimary } : {}),
            ...(url ? { url } : {}),
        },
    });
    // If URL changed, check if old image can be safely purged from R2
    if (url && url !== oldUrl) {
        const otherUses = await prisma_1.prisma.productImage.count({
            where: { url: oldUrl, id: { not: imageId } },
        });
        if (otherUses === 0) {
            const oldKey = r2MediaService_1.r2MediaService.extractObjectKeyFromUrl(oldUrl);
            if (oldKey) {
                await r2MediaService_1.r2MediaService.deleteObject(oldKey);
            }
        }
    }
    await logAdminAction(req, 'UPDATE_PRODUCT_IMAGE', 'ProductImage', imageId, { productId: id });
    res.json({ success: true, data: updated });
});
router.post('/orders/:id/cancel', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const initiateRefund = req.body?.initiateRefund !== false;
    const result = await (0, refundService_1.cancelOrderAndInitiateRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
        initiateRefund,
    });
    await logAdminAction(req, 'CANCEL_ORDER_AND_REFUND', 'Order', orderId, {
        reason,
        initiateRefund,
        refundId: result.refund?.id || null,
        razorpayRefundId: result.refund?.razorpayRefundId || null,
    });
    res.json({ success: true, data: result });
});
router.post('/orders/:id/refund', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const refund = await (0, refundService_1.initiateOrderRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
    });
    await logAdminAction(req, 'INITIATE_RAZORPAY_REFUND', 'Refund', refund.id, {
        orderId,
        razorpayRefundId: refund.razorpayRefundId,
        amount: refund.amount,
        status: refund.status,
    });
    res.json({ success: true, data: refund });
});
router.post('/orders/:id/refund/sync', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const refund = await (0, refundService_1.syncRefundStatusForOrder)(orderId);
    res.json({ success: true, data: refund });
});
router.delete('/products/:id/images/:imageId', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), async (req, res) => {
    const id = String(req.params.id);
    const imageId = String(req.params.imageId);
    const image = await prisma_1.prisma.productImage.findFirst({
        where: { id: imageId, productId: id },
    });
    if (!image)
        throw new errors_1.NotFoundError('Image not found');
    const deletedUrl = image.url;
    await prisma_1.prisma.productImage.delete({ where: { id: imageId } });
    // Safe R2 removal: delete physical object ONLY if no other database record references it
    const otherUses = await prisma_1.prisma.productImage.count({
        where: { url: deletedUrl },
    });
    if (otherUses === 0) {
        const objectKey = r2MediaService_1.r2MediaService.extractObjectKeyFromUrl(deletedUrl);
        if (objectKey) {
            await r2MediaService_1.r2MediaService.deleteObject(objectKey);
        }
    }
    await logAdminAction(req, 'DELETE_PRODUCT_IMAGE', 'ProductImage', imageId, { productId: id });
    res.json({ success: true, message: 'Image removed successfully' });
});
// ==========================================
// INVENTORY & STOCK MANAGEMENT (PHASE 5)
// ==========================================
router.get('/inventory', async (req, res) => {
    const { search, lowStockOnly, outOfStockOnly } = req.query;
    const where = {};
    if (search?.trim()) {
        where.OR = [
            { sku: { contains: search.trim(), mode: 'insensitive' } },
            { packSizeLabel: { contains: search.trim(), mode: 'insensitive' } },
            { product: { name: { contains: search.trim(), mode: 'insensitive' } } },
        ];
    }
    if (lowStockOnly === 'true') {
        where.stockQuantity = { gt: 0, lte: 5 };
    }
    else if (outOfStockOnly === 'true') {
        where.stockQuantity = 0;
    }
    const variants = await prisma_1.prisma.productVariant.findMany({
        where,
        include: {
            product: {
                select: {
                    id: true,
                    name: true,
                    slug: true,
                    status: true,
                    category: { select: { id: true, name: true } },
                    images: { take: 1, orderBy: { sortOrder: 'asc' } },
                },
            },
        },
        orderBy: [{ stockQuantity: 'asc' }, { updatedAt: 'desc' }],
    });
    res.json({ success: true, data: variants });
});
router.post('/inventory/adjustments', (0, auth_1.requireAdminRole)('CATALOG_MANAGER', 'ORDER_MANAGER'), (0, validate_1.validate)(schemas_1.adminInventoryAdjustmentSchema), async (req, res) => {
    const { variantId, adjustmentType, quantity, reason, reference, note } = req.body;
    const variant = await prisma_1.prisma.productVariant.findUnique({
        where: { id: variantId },
        include: { product: { select: { id: true, name: true } } },
    });
    if (!variant)
        throw new errors_1.NotFoundError('Product variant not found');
    const previousQuantity = variant.stockQuantity;
    let newQuantity = previousQuantity;
    if (adjustmentType === 'SET') {
        newQuantity = quantity;
    }
    else if (adjustmentType === 'INCREMENT') {
        newQuantity = previousQuantity + quantity;
    }
    else if (adjustmentType === 'DECREMENT') {
        newQuantity = previousQuantity - quantity;
        if (newQuantity < 0) {
            throw new errors_1.BadRequestError(`Cannot decrement by ${quantity}. Current stock is only ${previousQuantity} units.`);
        }
    }
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        const v = await tx.productVariant.update({
            where: { id: variantId },
            data: {
                stockQuantity: newQuantity,
                isAvailable: newQuantity > 0,
            },
        });
        await tx.auditLog.create({
            data: {
                adminId: req.admin.id,
                action: 'INVENTORY_ADJUSTMENT',
                entityType: 'ProductVariant',
                entityId: variantId,
                metadata: {
                    productName: variant.product.name,
                    sku: variant.sku,
                    adjustmentType,
                    quantityChange: newQuantity - previousQuantity,
                    previousQuantity,
                    newQuantity,
                    reason,
                    reference: reference ?? null,
                    note: note ?? null,
                    adminEmail: req.admin.email,
                },
                ipAddress: req.ip ?? null,
            },
        });
        return v;
    });
    res.json({
        success: true,
        data: {
            variant: updated,
            previousQuantity,
            newQuantity,
            adjustedBy: req.admin.fullName,
        },
    });
});
router.get('/inventory/adjustments', async (_req, res) => {
    const adjustments = await prisma_1.prisma.auditLog.findMany({
        where: { action: 'INVENTORY_ADJUSTMENT' },
        include: { admin: { select: { fullName: true, email: true, role: true } } },
        orderBy: { createdAt: 'desc' },
        take: 50,
    });
    res.json({ success: true, data: adjustments });
});
router.patch('/variants/:variantId/stock', (0, auth_1.requireAdminRole)('CATALOG_MANAGER', 'ORDER_MANAGER'), (0, validate_1.validate)(schemas_1.adminVariantStockSchema), async (req, res) => {
    const variantId = String(req.params.variantId);
    const { stockQuantity, price, salePrice } = req.body;
    const updated = await prisma_1.prisma.productVariant.update({
        where: { id: variantId },
        data: {
            ...(stockQuantity !== undefined ? { stockQuantity, isAvailable: stockQuantity > 0 } : {}),
            ...(price !== undefined ? { price } : {}),
            ...(salePrice !== undefined ? { salePrice } : {}),
        },
    });
    await logAdminAction(req, 'UPDATE_VARIANT', 'ProductVariant', updated.id, {
        stockQuantity,
        price,
    });
    res.json({ success: true, data: updated });
});
router.post('/orders/:id/cancel', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const initiateRefund = req.body?.initiateRefund !== false;
    const result = await (0, refundService_1.cancelOrderAndInitiateRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
        initiateRefund,
    });
    await logAdminAction(req, 'CANCEL_ORDER_AND_REFUND', 'Order', orderId, {
        reason,
        initiateRefund,
        refundId: result.refund?.id || null,
        razorpayRefundId: result.refund?.razorpayRefundId || null,
    });
    res.json({ success: true, data: result });
});
router.post('/orders/:id/refund', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const refund = await (0, refundService_1.initiateOrderRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
    });
    await logAdminAction(req, 'INITIATE_RAZORPAY_REFUND', 'Refund', refund.id, {
        orderId,
        razorpayRefundId: refund.razorpayRefundId,
        amount: refund.amount,
        status: refund.status,
    });
    res.json({ success: true, data: refund });
});
router.post('/orders/:id/refund/sync', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const refund = await (0, refundService_1.syncRefundStatusForOrder)(orderId);
    res.json({ success: true, data: refund });
});
// ==========================================
// CATEGORIES MANAGEMENT
// ==========================================
router.get('/categories', async (_req, res) => {
    const categories = await prisma_1.prisma.category.findMany({
        include: { _count: { select: { products: true } } },
        orderBy: { sortOrder: 'asc' },
    });
    res.json({ success: true, data: categories });
});
router.post('/categories', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), (0, validate_1.validate)(schemas_1.adminCategorySchema), async (req, res) => {
    const category = await prisma_1.prisma.category.create({ data: req.body });
    await logAdminAction(req, 'CREATE_CATEGORY', 'Category', category.id);
    res.status(201).json({ success: true, data: category });
});
router.patch('/categories/:id', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), (0, validate_1.validate)(schemas_1.adminCategoryUpdateSchema), async (req, res) => {
    const id = String(req.params.id);
    const updated = await prisma_1.prisma.category.update({
        where: { id },
        data: req.body,
    });
    await logAdminAction(req, 'UPDATE_CATEGORY', 'Category', updated.id);
    res.json({ success: true, data: updated });
});
router.post('/orders/:id/cancel', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const initiateRefund = req.body?.initiateRefund !== false;
    const result = await (0, refundService_1.cancelOrderAndInitiateRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
        initiateRefund,
    });
    await logAdminAction(req, 'CANCEL_ORDER_AND_REFUND', 'Order', orderId, {
        reason,
        initiateRefund,
        refundId: result.refund?.id || null,
        razorpayRefundId: result.refund?.razorpayRefundId || null,
    });
    res.json({ success: true, data: result });
});
router.post('/orders/:id/refund', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const refund = await (0, refundService_1.initiateOrderRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
    });
    await logAdminAction(req, 'INITIATE_RAZORPAY_REFUND', 'Refund', refund.id, {
        orderId,
        razorpayRefundId: refund.razorpayRefundId,
        amount: refund.amount,
        status: refund.status,
    });
    res.json({ success: true, data: refund });
});
router.post('/orders/:id/refund/sync', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const refund = await (0, refundService_1.syncRefundStatusForOrder)(orderId);
    res.json({ success: true, data: refund });
});
router.delete('/categories/:id', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), async (req, res) => {
    const id = String(req.params.id);
    const productCount = await prisma_1.prisma.product.count({ where: { categoryId: id } });
    if (productCount > 0) {
        // Toggle inactive instead of hard delete to prevent orphan product references
        const updated = await prisma_1.prisma.category.update({
            where: { id },
            data: { isActive: false },
        });
        await logAdminAction(req, 'DEACTIVATE_CATEGORY', 'Category', id, { productCount });
        res.json({
            success: true,
            data: updated,
            message: 'Category has associated products and was marked inactive.',
        });
        return;
    }
    await prisma_1.prisma.category.delete({ where: { id } });
    await logAdminAction(req, 'DELETE_CATEGORY', 'Category', id);
    res.json({ success: true, message: 'Category deleted successfully' });
});
// ==========================================
// ORDER & SHIPMENT MANAGEMENT (PHASES 6 & 7)
// ==========================================
const ALLOWED_TRANSITIONS = {
    PENDING: ['CONFIRMED', 'CANCELLED'],
    CONFIRMED: ['PACKED', 'CANCELLED'],
    PACKED: ['SHIPPED', 'CANCELLED'],
    SHIPPED: ['OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'],
    OUT_FOR_DELIVERY: ['DELIVERED', 'CANCELLED'],
    DELIVERED: ['REFUNDED'],
    CANCELLED: [],
    REFUNDED: [],
};
function mapOrderToShipmentStatus(orderStatus) {
    switch (orderStatus) {
        case 'CONFIRMED':
            return 'PENDING';
        case 'PACKED':
            return 'MANIFESTED';
        case 'SHIPPED':
            return 'IN_TRANSIT';
        case 'OUT_FOR_DELIVERY':
            return 'OUT_FOR_DELIVERY';
        case 'DELIVERED':
            return 'DELIVERED';
        case 'CANCELLED':
            return 'CANCELLED';
        default:
            return 'PENDING';
    }
}
router.get('/orders', (0, auth_1.requireAdminRole)('ORDER_MANAGER', 'SUPPORT_AGENT'), async (req, res) => {
    const { search, status, paymentStatus, paymentMethod, dateFrom, dateTo, page = '1', limit = '50', } = req.query;
    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(100, Math.max(1, Number(limit) || 50));
    const skip = (pageNum - 1) * limitNum;
    const where = { isArchived: false };
    if (status && status !== 'ALL') {
        if (['PENDING', 'CONFIRMED', 'PACKED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'REFUNDED'].includes(status.toUpperCase())) {
            where.status = status.toUpperCase();
        }
    }
    if (paymentStatus && paymentStatus !== 'ALL') {
        where.paymentStatus = paymentStatus;
    }
    if (paymentMethod && paymentMethod !== 'ALL') {
        where.paymentMethod = paymentMethod;
    }
    if (search?.trim()) {
        where.OR = [
            { orderNumber: { contains: search.trim(), mode: 'insensitive' } },
            { customerNameSnapshot: { contains: search.trim(), mode: 'insensitive' } },
            { customerEmailSnapshot: { contains: search.trim(), mode: 'insensitive' } },
            { customerPhoneSnapshot: { contains: search.trim(), mode: 'insensitive' } },
        ];
    }
    if (dateFrom || dateTo) {
        where.createdAt = {
            ...(dateFrom ? { gte: new Date(dateFrom) } : {}),
            ...(dateTo ? { lte: new Date(dateTo) } : {}),
        };
    }
    const [orders, total] = await Promise.all([
        prisma_1.prisma.order.findMany({
            where,
            include: {
                items: true,
                shipment: true,
                payments: true,
                refunds: { orderBy: { createdAt: 'desc' } },
                history: { orderBy: { createdAt: 'desc' } },
                customer: { select: { id: true, fullName: true, email: true, phone: true } },
            },
            orderBy: { createdAt: 'desc' },
            skip,
            take: limitNum,
        }),
        prisma_1.prisma.order.count({ where }),
    ]);
    const totalPages = Math.max(1, Math.ceil(total / limitNum));
    const hasNextPage = pageNum < totalPages;
    const hasPreviousPage = pageNum > 1;
    const config = await (0, shipmentSyncService_1.getOrCreateDeliveryConfig)();
    const enrichedOrders = orders.map((o) => ({
        ...o,
        calculatedWeight: (0, weightCalculator_1.calculateOrderShipmentWeight)(o.items, config.outerPackagingWeightGrams),
    }));
    res.json({
        success: true,
        data: enrichedOrders,
        items: orders,
        meta: {
            page: pageNum,
            limit: limitNum,
            total,
            totalItems: total,
            totalPages,
            hasNextPage,
            hasPreviousPage,
        },
        pagination: {
            page: pageNum,
            limit: limitNum,
            totalItems: total,
            totalPages,
            hasNextPage,
            hasPreviousPage,
        },
    });
});
router.get('/orders/:id', (0, auth_1.requireAdminRole)('ORDER_MANAGER', 'SUPPORT_AGENT'), async (req, res) => {
    const id = String(req.params.id);
    const order = await prisma_1.prisma.order.findFirst({
        where: { OR: [{ id }, { orderNumber: id }] },
        include: {
            items: true,
            shipment: true,
            payments: true,
            history: { orderBy: { createdAt: 'asc' } },
            customer: { select: { id: true, fullName: true, email: true, phone: true } },
        },
    });
    if (!order)
        throw new errors_1.NotFoundError('Order not found');
    res.json({ success: true, data: order });
});
router.patch('/orders/:id/status', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), (0, validate_1.validate)(schemas_1.adminOrderStatusSchema), async (req, res) => {
    const id = String(req.params.id);
    const { status, note, carrier, trackingNumber, carrierTrackingUrl, estimatedDelivery, paymentStatus, } = req.body;
    const existingOrder = await prisma_1.prisma.order.findUnique({
        where: { id },
        include: { shipment: true, payments: true, items: true },
    });
    if (!existingOrder) {
        throw new errors_1.NotFoundError('Order not found');
    }
    // Validate status transition
    if (existingOrder.status !== status) {
        const allowed = ALLOWED_TRANSITIONS[existingOrder.status] ?? [];
        if (!allowed.includes(status)) {
            throw new errors_1.BadRequestError(`Invalid status transition from ${existingOrder.status} to ${status}. Allowed next states: ${allowed.join(', ') || 'None (terminal state)'}`);
        }
    }
    // Resolve carrier tracking URL if not explicitly provided
    const resolvedCarrier = carrier || existingOrder.shipment?.carrier || 'Delhivery Express';
    const resolvedTrackingNumber = trackingNumber || existingOrder.shipment?.trackingNumber || null;
    const resolvedTrackingUrl = carrierTrackingUrl ||
        existingOrder.shipment?.carrierTrackingUrl ||
        (0, shippingProvider_1.buildCarrierTrackingUrl)(resolvedCarrier, resolvedTrackingNumber);
    const now = new Date();
    const adminIdentifier = `Admin (${req.admin.fullName})`;
    const shipmentStatus = mapOrderToShipmentStatus(status);
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        // 1. Restock items if cancelling
        if (status === 'CANCELLED' && existingOrder.status !== 'CANCELLED') {
            for (const item of existingOrder.items) {
                await tx.productVariant.update({
                    where: { id: item.variantId },
                    data: { stockQuantity: { increment: item.quantity } },
                });
            }
        }
        // 2. Update order and create status history
        await tx.order.update({
            where: { id },
            data: {
                status,
                ...(paymentStatus ? { paymentStatus } : {}),
                history: {
                    create: {
                        status,
                        note: note ?? `Order updated to ${status} by admin`,
                        updatedBy: adminIdentifier,
                        carrier: resolvedCarrier,
                        trackingNumber: resolvedTrackingNumber,
                        carrierTrackingUrl: resolvedTrackingUrl,
                    },
                },
            },
        });
        // 3. Upsert shipment details
        await tx.shipment.upsert({
            where: { orderId: id },
            create: {
                orderId: id,
                carrier: resolvedCarrier,
                trackingNumber: resolvedTrackingNumber,
                carrierTrackingUrl: resolvedTrackingUrl,
                status: shipmentStatus,
                estimatedDelivery: estimatedDelivery ? new Date(estimatedDelivery) : null,
                shippedAt: status === 'SHIPPED' ? now : null,
                deliveredAt: status === 'DELIVERED' ? now : null,
            },
            update: {
                carrier: resolvedCarrier,
                ...(resolvedTrackingNumber ? { trackingNumber: resolvedTrackingNumber } : {}),
                ...(resolvedTrackingUrl ? { carrierTrackingUrl: resolvedTrackingUrl } : {}),
                status: shipmentStatus,
                ...(estimatedDelivery ? { estimatedDelivery: new Date(estimatedDelivery) } : {}),
                ...(status === 'SHIPPED' && !existingOrder.shipment?.shippedAt ? { shippedAt: now } : {}),
                ...(status === 'DELIVERED' && !existingOrder.shipment?.deliveredAt ? { deliveredAt: now } : {}),
            },
        });
        // 4. If paymentStatus was updated (e.g. COD marked as CAPTURED on delivery)
        if (paymentStatus && paymentStatus === 'CAPTURED') {
            const existingPayment = existingOrder.payments[0];
            if (existingPayment) {
                await tx.payment.update({
                    where: { id: existingPayment.id },
                    data: { status: 'CAPTURED', paidAt: now },
                });
            }
            else {
                await tx.payment.create({
                    data: {
                        orderId: id,
                        amount: existingOrder.totalAmount,
                        currency: 'INR',
                        provider: existingOrder.paymentMethod === 'COD' ? 'cash_on_delivery' : 'manual_admin',
                        status: 'CAPTURED',
                        paidAt: now,
                    },
                });
            }
        }
        return tx.order.findUnique({
            where: { id },
            include: {
                items: true,
                shipment: true,
                payments: true,
                history: { orderBy: { createdAt: 'desc' } },
            },
        });
    }, { maxWait: 15000, timeout: 30000 });
    await logAdminAction(req, 'UPDATE_ORDER_STATUS', 'Order', updated.id, {
        previousStatus: existingOrder.status,
        newStatus: status,
        paymentStatus: paymentStatus ?? existingOrder.paymentStatus,
        carrier: resolvedCarrier,
        trackingNumber: resolvedTrackingNumber,
        note,
    });
    res.json({ success: true, data: updated });
});
router.post('/orders/:id/cancel', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const initiateRefund = req.body?.initiateRefund !== false;
    const result = await (0, refundService_1.cancelOrderAndInitiateRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
        initiateRefund,
    });
    await logAdminAction(req, 'CANCEL_ORDER_AND_REFUND', 'Order', orderId, {
        reason,
        initiateRefund,
        refundId: result.refund?.id || null,
        razorpayRefundId: result.refund?.razorpayRefundId || null,
    });
    res.json({ success: true, data: result });
});
router.post('/orders/:id/refund', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const refund = await (0, refundService_1.initiateOrderRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
    });
    await logAdminAction(req, 'INITIATE_RAZORPAY_REFUND', 'Refund', refund.id, {
        orderId,
        razorpayRefundId: refund.razorpayRefundId,
        amount: refund.amount,
        status: refund.status,
    });
    res.json({ success: true, data: refund });
});
router.post('/orders/:id/refund/sync', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const refund = await (0, refundService_1.syncRefundStatusForOrder)(orderId);
    res.json({ success: true, data: refund });
});
// ==========================================
// AUDITABLE COD PAYMENT COLLECTION (PHASE 8)
// ==========================================
router.post('/orders/:id/collect-cod', (0, auth_1.requireAdminRole)('STORE_MANAGER'), async (req, res) => {
    const id = String(req.params.id);
    const { amountCollected, providerReference, notes } = req.body;
    const existingOrder = await prisma_1.prisma.order.findUnique({
        where: { id },
        include: {
            payments: true,
            items: true,
            shipment: true,
        },
    });
    if (!existingOrder) {
        throw new errors_1.NotFoundError('Order not found');
    }
    if (existingOrder.paymentMethod !== 'COD') {
        throw new errors_1.BadRequestError('Cannot record COD collection: this order payment method is not Cash on Delivery.');
    }
    if (existingOrder.status === 'CANCELLED' || existingOrder.status === 'REFUNDED') {
        throw new errors_1.BadRequestError(`Cannot record COD collection: order is currently ${existingOrder.status}.`);
    }
    const alreadyCaptured = existingOrder.payments
        .filter((p) => p.status === 'CAPTURED')
        .reduce((sum, p) => sum + p.amount, 0);
    const outstandingBalance = Math.max(0, existingOrder.totalAmount - alreadyCaptured);
    if (outstandingBalance <= 0) {
        throw new errors_1.BadRequestError('This COD order has already been fully collected and settled.');
    }
    const collectionAmount = amountCollected !== undefined ? Number(amountCollected) : outstandingBalance;
    if (!Number.isFinite(collectionAmount) || collectionAmount <= 0) {
        throw new errors_1.BadRequestError('Collection amount must be a positive number of rupees.');
    }
    if (collectionAmount > outstandingBalance) {
        throw new errors_1.BadRequestError(`Collection amount of ₹${collectionAmount} exceeds remaining outstanding balance of ₹${outstandingBalance}.`);
    }
    const now = new Date();
    const adminIdentifier = req.admin?.fullName ? `${req.admin.fullName} (${req.admin.email})` : 'admin';
    const isFullSettlement = alreadyCaptured + collectionAmount >= existingOrder.totalAmount;
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        // 1. Create auditable payment record
        await tx.payment.create({
            data: {
                orderId: existingOrder.id,
                amount: collectionAmount,
                currency: 'INR',
                provider: 'cash_on_delivery',
                transactionId: providerReference?.trim() || `COD-${existingOrder.orderNumber}-${Date.now()}`,
                status: 'CAPTURED',
                paidAt: now,
                rawPayload: {
                    collectedByAdminId: req.admin.id,
                    collectedByAdminEmail: req.admin.email,
                    collectedByAdminName: req.admin.fullName,
                    expectedAmount: existingOrder.totalAmount,
                    amountCollected: collectionAmount,
                    outstandingBefore: outstandingBalance,
                    outstandingAfter: outstandingBalance - collectionAmount,
                    providerReference: providerReference?.trim() || null,
                    notes: notes?.trim() || 'COD payment collected',
                    timestamp: now.toISOString(),
                },
            },
        });
        // 2. Update order payment status and history
        await tx.order.update({
            where: { id: existingOrder.id },
            data: {
                paymentStatus: isFullSettlement ? 'CAPTURED' : existingOrder.paymentStatus,
                history: {
                    create: {
                        status: existingOrder.status,
                        note: `COD Collection of ₹${collectionAmount} confirmed by ${adminIdentifier}. ${notes ? 'Note: ' + notes : ''} [Ref: ${providerReference?.trim() || 'N/A'}]`,
                        updatedBy: req.admin.email,
                    },
                },
            },
        });
        return tx.order.findUnique({
            where: { id: existingOrder.id },
            include: {
                items: true,
                shipment: true,
                payments: { orderBy: { createdAt: 'desc' } },
                history: { orderBy: { createdAt: 'desc' } },
            },
        });
    }, { maxWait: 10000, timeout: 20000 });
    await logAdminAction(req, 'COLLECT_COD_PAYMENT', 'Order', existingOrder.id, {
        amountCollected: collectionAmount,
        outstandingBefore: outstandingBalance,
        outstandingAfter: outstandingBalance - collectionAmount,
        providerReference,
        isFullSettlement,
        notes,
    });
    res.json({
        success: true,
        message: `COD collection of ₹${collectionAmount} successfully recorded!`,
        data: updated,
    });
});
// ==========================================
// USER / CUSTOMER MANAGEMENT (PHASE 8)
// ==========================================
router.get('/customers', (0, auth_1.requireAdminRole)('SUPPORT_AGENT'), async (req, res) => {
    const { search, status, sort = 'newest', page = '1', limit = '50', } = req.query;
    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(100, Math.max(1, Number(limit) || 50));
    const skip = (pageNum - 1) * limitNum;
    const where = {};
    if (search?.trim()) {
        where.OR = [
            { fullName: { contains: search.trim(), mode: 'insensitive' } },
            { email: { contains: search.trim(), mode: 'insensitive' } },
            { phone: { contains: search.trim(), mode: 'insensitive' } },
        ];
    }
    if (status && ['ACTIVE', 'PENDING_VERIFICATION', 'SUSPENDED', 'DELETED'].includes(status.toUpperCase())) {
        where.status = status.toUpperCase();
    }
    const orderBy = sort === 'oldest'
        ? { createdAt: 'asc' }
        : sort === 'name_asc'
            ? { fullName: 'asc' }
            : sort === 'name_desc'
                ? { fullName: 'desc' }
                : sort === 'orders_desc'
                    ? { orders: { _count: 'desc' } }
                    : { createdAt: 'desc' };
    const [customers, total] = await Promise.all([
        prisma_1.prisma.customer.findMany({
            where,
            select: {
                id: true,
                fullName: true,
                email: true,
                phone: true,
                status: true,
                emailVerified: true,
                createdAt: true,
                updatedAt: true,
                _count: { select: { orders: true, subscriptions: true } },
                orders: {
                    where: { status: { notIn: ['CANCELLED', 'REFUNDED'] } },
                    select: { totalAmount: true },
                },
                sessions: {
                    take: 1,
                    orderBy: { lastActivityAt: 'desc' },
                    select: { lastActivityAt: true },
                },
            },
            orderBy,
            skip,
            take: limitNum,
        }),
        prisma_1.prisma.customer.count({ where }),
    ]);
    const formatted = customers.map((c) => {
        const totalSpend = c.orders.reduce((sum, o) => sum + o.totalAmount, 0);
        return {
            id: c.id,
            fullName: c.fullName,
            email: c.email,
            phone: c.phone,
            status: c.status,
            emailVerified: c.emailVerified,
            createdAt: c.createdAt,
            updatedAt: c.updatedAt,
            lastActivityAt: c.sessions[0]?.lastActivityAt ?? null,
            orderCount: c._count.orders,
            subscriptionCount: c._count.subscriptions,
            totalSpend,
        };
    });
    if (sort === 'spend_desc') {
        formatted.sort((a, b) => b.totalSpend - a.totalSpend);
    }
    const totalPages = Math.max(1, Math.ceil(total / limitNum));
    const hasNextPage = pageNum < totalPages;
    const hasPreviousPage = pageNum > 1;
    res.json({
        success: true,
        data: formatted,
        items: formatted,
        meta: {
            page: pageNum,
            limit: limitNum,
            total,
            totalItems: total,
            totalPages,
            hasNextPage,
            hasPreviousPage,
        },
        pagination: {
            page: pageNum,
            limit: limitNum,
            totalItems: total,
            totalPages,
            hasNextPage,
            hasPreviousPage,
        },
    });
});
router.get('/customers/:id', (0, auth_1.requireAdminRole)('SUPPORT_AGENT'), async (req, res) => {
    const id = String(req.params.id);
    const customer = await prisma_1.prisma.customer.findUnique({
        where: { id },
        select: {
            id: true,
            fullName: true,
            email: true,
            phone: true,
            status: true,
            marketingConsent: true,
            emailVerified: true,
            createdAt: true,
            updatedAt: true,
            addresses: {
                orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
            },
            orders: {
                take: 25,
                orderBy: { createdAt: 'desc' },
                select: {
                    id: true,
                    orderNumber: true,
                    totalAmount: true,
                    status: true,
                    paymentStatus: true,
                    paymentMethod: true,
                    createdAt: true,
                },
            },
            sessions: {
                take: 10,
                orderBy: { lastActivityAt: 'desc' },
                select: {
                    id: true,
                    userAgent: true,
                    lastActivityAt: true,
                    expiresAt: true,
                    revokedAt: true,
                    createdAt: true,
                },
            },
            _count: { select: { orders: true, subscriptions: true } },
        },
    });
    if (!customer)
        throw new errors_1.NotFoundError('User not found');
    const now = new Date();
    const activeSessionCount = customer.sessions.filter((s) => !s.revokedAt && s.expiresAt > now).length;
    const totalSpend = customer.orders
        .filter((o) => !['CANCELLED', 'REFUNDED'].includes(o.status))
        .reduce((sum, o) => sum + o.totalAmount, 0);
    res.json({
        success: true,
        data: {
            ...customer,
            orderCount: customer._count.orders,
            subscriptionCount: customer._count.subscriptions,
            totalSpend,
            activeSessionCount,
            lastActivityAt: customer.sessions[0]?.lastActivityAt ?? null,
        },
    });
});
const updateCustomerStatusSchema = zod_1.z.object({
    status: zod_1.z.enum(['ACTIVE', 'SUSPENDED']),
    reason: zod_1.z.string().trim().max(300).optional(),
});
router.patch('/customers/:id/status', (0, auth_1.requireAdminRole)('SUPER_ADMIN'), async (req, res) => {
    const id = String(req.params.id);
    const parsed = updateCustomerStatusSchema.safeParse(req.body);
    if (!parsed.success) {
        throw new errors_1.BadRequestError('Invalid status update payload. Allowed status: ACTIVE, SUSPENDED.');
    }
    const existing = await prisma_1.prisma.customer.findUnique({
        where: { id },
        select: { id: true, fullName: true, email: true, status: true },
    });
    if (!existing)
        throw new errors_1.NotFoundError('User not found');
    const { status: nextStatus, reason } = parsed.data;
    const now = new Date();
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        const customer = await tx.customer.update({
            where: { id },
            data: { status: nextStatus },
            select: {
                id: true,
                fullName: true,
                email: true,
                phone: true,
                status: true,
                emailVerified: true,
                createdAt: true,
                updatedAt: true,
            },
        });
        if (nextStatus !== 'ACTIVE') {
            await tx.customerSession.updateMany({
                where: { customerId: id, revokedAt: null },
                data: { revokedAt: now },
            });
            await tx.refreshToken.updateMany({
                where: { customerId: id, revokedAt: null },
                data: { revokedAt: now },
            });
        }
        if (req.admin?.id) {
            await tx.auditLog.create({
                data: {
                    adminId: req.admin.id,
                    action: nextStatus === 'ACTIVE' ? 'USER_ACTIVATED' : 'USER_SUSPENDED',
                    entityType: 'Customer',
                    entityId: id,
                    metadata: {
                        previousStatus: existing.status,
                        newStatus: nextStatus,
                        reason: reason || null,
                    },
                    ipAddress: req.ip || null,
                },
            });
        }
        return customer;
    });
    res.json({ success: true, data: updated });
});
router.post('/orders/:id/cancel', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const initiateRefund = req.body?.initiateRefund !== false;
    const result = await (0, refundService_1.cancelOrderAndInitiateRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
        initiateRefund,
    });
    await logAdminAction(req, 'CANCEL_ORDER_AND_REFUND', 'Order', orderId, {
        reason,
        initiateRefund,
        refundId: result.refund?.id || null,
        razorpayRefundId: result.refund?.razorpayRefundId || null,
    });
    res.json({ success: true, data: result });
});
router.post('/orders/:id/refund', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const refund = await (0, refundService_1.initiateOrderRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
    });
    await logAdminAction(req, 'INITIATE_RAZORPAY_REFUND', 'Refund', refund.id, {
        orderId,
        razorpayRefundId: refund.razorpayRefundId,
        amount: refund.amount,
        status: refund.status,
    });
    res.json({ success: true, data: refund });
});
router.post('/orders/:id/refund/sync', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const refund = await (0, refundService_1.syncRefundStatusForOrder)(orderId);
    res.json({ success: true, data: refund });
});
// ==========================================
// NOTIFICATIONS & ALERTS (PHASE 9)
// ==========================================
router.get('/notifications', async (_req, res) => {
    const [lowStockVariants, pendingOrders, recentOrders] = await Promise.all([
        prisma_1.prisma.productVariant.findMany({
            where: { stockQuantity: { lte: 5 } },
            include: { product: { select: { name: true, slug: true } } },
            take: 20,
        }),
        prisma_1.prisma.order.count({ where: { status: 'PENDING' } }),
        prisma_1.prisma.order.findMany({
            take: 5,
            orderBy: { createdAt: 'desc' },
            select: { id: true, orderNumber: true, customerNameSnapshot: true, totalAmount: true, createdAt: true },
        }),
    ]);
    const notifications = [
        ...(pendingOrders > 0
            ? [
                {
                    id: 'pending-orders-alert',
                    type: 'ORDER_PENDING',
                    title: `${pendingOrders} Pending Order${pendingOrders > 1 ? 's' : ''}`,
                    message: `There are ${pendingOrders} orders awaiting confirmation.`,
                    severity: 'warning',
                    createdAt: new Date().toISOString(),
                },
            ]
            : []),
        ...lowStockVariants.map((v) => ({
            id: `low-stock-${v.id}`,
            type: 'LOW_STOCK',
            title: v.stockQuantity === 0 ? 'Out of Stock Alert' : 'Low Stock Alert',
            message: `${v.product.name} (${v.packSizeLabel}) has ${v.stockQuantity} units remaining.`,
            severity: v.stockQuantity === 0 ? 'error' : 'warning',
            createdAt: v.updatedAt.toISOString(),
            link: `/admin/inventory`,
        })),
        ...recentOrders.map((o) => ({
            id: `new-order-${o.id}`,
            type: 'NEW_ORDER',
            title: `Order #${o.orderNumber}`,
            message: `${o.customerNameSnapshot} placed an order for ₹${o.totalAmount.toLocaleString('en-IN')}.`,
            severity: 'info',
            createdAt: o.createdAt.toISOString(),
            link: `/admin/orders`,
        })),
    ];
    res.json({ success: true, data: notifications });
});
// ==========================================
// PROMOTIONS & COUPONS (PHASE 10)
// ==========================================
router.get('/coupons', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), async (_req, res) => {
    const coupons = await prisma_1.prisma.coupon.findMany({
        orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, data: coupons });
});
router.post('/coupons', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), (0, validate_1.validate)(schemas_1.adminCouponSchema), async (req, res) => {
    const existing = await prisma_1.prisma.coupon.findUnique({ where: { code: req.body.code } });
    if (existing) {
        throw new errors_1.BadRequestError(`Coupon code "${req.body.code}" already exists`);
    }
    const coupon = await prisma_1.prisma.coupon.create({ data: req.body });
    await logAdminAction(req, 'CREATE_COUPON', 'Coupon', coupon.id, { code: coupon.code });
    res.status(201).json({ success: true, data: coupon });
});
router.patch('/coupons/:id', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), (0, validate_1.validate)(schemas_1.adminCouponUpdateSchema), async (req, res) => {
    const id = String(req.params.id);
    const updated = await prisma_1.prisma.coupon.update({
        where: { id },
        data: req.body,
    });
    await logAdminAction(req, 'UPDATE_COUPON', 'Coupon', updated.id);
    res.json({ success: true, data: updated });
});
router.post('/orders/:id/cancel', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const initiateRefund = req.body?.initiateRefund !== false;
    const result = await (0, refundService_1.cancelOrderAndInitiateRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
        initiateRefund,
    });
    await logAdminAction(req, 'CANCEL_ORDER_AND_REFUND', 'Order', orderId, {
        reason,
        initiateRefund,
        refundId: result.refund?.id || null,
        razorpayRefundId: result.refund?.razorpayRefundId || null,
    });
    res.json({ success: true, data: result });
});
router.post('/orders/:id/refund', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const refund = await (0, refundService_1.initiateOrderRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
    });
    await logAdminAction(req, 'INITIATE_RAZORPAY_REFUND', 'Refund', refund.id, {
        orderId,
        razorpayRefundId: refund.razorpayRefundId,
        amount: refund.amount,
        status: refund.status,
    });
    res.json({ success: true, data: refund });
});
router.post('/orders/:id/refund/sync', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const refund = await (0, refundService_1.syncRefundStatusForOrder)(orderId);
    res.json({ success: true, data: refund });
});
router.delete('/coupons/:id', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), async (req, res) => {
    const id = String(req.params.id);
    const updated = await prisma_1.prisma.coupon.update({
        where: { id },
        data: { isActive: false },
    });
    await logAdminAction(req, 'DEACTIVATE_COUPON', 'Coupon', id);
    res.json({ success: true, data: updated });
});
router.post('/orders/:id/cancel', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const initiateRefund = req.body?.initiateRefund !== false;
    const result = await (0, refundService_1.cancelOrderAndInitiateRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
        initiateRefund,
    });
    await logAdminAction(req, 'CANCEL_ORDER_AND_REFUND', 'Order', orderId, {
        reason,
        initiateRefund,
        refundId: result.refund?.id || null,
        razorpayRefundId: result.refund?.razorpayRefundId || null,
    });
    res.json({ success: true, data: result });
});
router.post('/orders/:id/refund', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const refund = await (0, refundService_1.initiateOrderRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
    });
    await logAdminAction(req, 'INITIATE_RAZORPAY_REFUND', 'Refund', refund.id, {
        orderId,
        razorpayRefundId: refund.razorpayRefundId,
        amount: refund.amount,
        status: refund.status,
    });
    res.json({ success: true, data: refund });
});
router.post('/orders/:id/refund/sync', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const refund = await (0, refundService_1.syncRefundStatusForOrder)(orderId);
    res.json({ success: true, data: refund });
});
// ==========================================
// REPORTS & CSV EXPORTS (PHASE 11)
// ==========================================
router.get('/reports/sales', async (req, res) => {
    const { dateFrom, dateTo } = req.query;
    const where = {
        status: { notIn: ['CANCELLED', 'REFUNDED'] },
    };
    if (dateFrom || dateTo) {
        where.createdAt = {
            ...(dateFrom ? { gte: new Date(dateFrom) } : {}),
            ...(dateTo ? { lte: new Date(dateTo) } : {}),
        };
    }
    const orders = await prisma_1.prisma.order.findMany({
        where,
        select: {
            id: true,
            orderNumber: true,
            totalAmount: true,
            subtotalAmount: true,
            shippingCharge: true,
            couponDiscount: true,
            paymentMethod: true,
            paymentStatus: true,
            createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
    });
    const totalGross = orders.reduce((sum, o) => sum + o.subtotalAmount, 0);
    const totalShipping = orders.reduce((sum, o) => sum + o.shippingCharge, 0);
    const totalDiscounts = orders.reduce((sum, o) => sum + o.couponDiscount, 0);
    const totalNet = orders.reduce((sum, o) => sum + o.totalAmount, 0);
    res.json({
        success: true,
        data: {
            orderCount: orders.length,
            totalGross,
            totalShipping,
            totalDiscounts,
            totalNet,
            orders,
        },
    });
});
router.get('/reports/export/:type', async (req, res) => {
    const type = String(req.params.type).toLowerCase();
    if (type === 'orders') {
        const orders = await prisma_1.prisma.order.findMany({
            take: 1000,
            orderBy: { createdAt: 'desc' },
            select: {
                orderNumber: true,
                customerNameSnapshot: true,
                customerEmailSnapshot: true,
                customerPhoneSnapshot: true,
                status: true,
                paymentStatus: true,
                paymentMethod: true,
                subtotalAmount: true,
                shippingCharge: true,
                couponDiscount: true,
                totalAmount: true,
                createdAt: true,
            },
        });
        const csvRows = orders.map((o) => ({
            'Order Number': o.orderNumber,
            'Customer Name': o.customerNameSnapshot,
            'Email': o.customerEmailSnapshot,
            'Phone': o.customerPhoneSnapshot,
            'Order Status': o.status,
            'Payment Status': o.paymentStatus,
            'Payment Method': o.paymentMethod,
            'Subtotal (₹)': o.subtotalAmount.toFixed(2),
            'Shipping (₹)': o.shippingCharge.toFixed(2),
            'Discount (₹)': o.couponDiscount.toFixed(2),
            'Total Amount (₹)': o.totalAmount.toFixed(2),
            'Created At': o.createdAt.toISOString(),
        }));
        const headers = Object.keys(csvRows[0] || {}).map((k) => ({ key: k, label: k }));
        const headerLine = headers.map((h) => `"${h.label}"`).join(',');
        const lines = csvRows.map((r) => headers.map((h) => `"${String(r[h.key] ?? '').replace(/"/g, '""')}"`).join(','));
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="orders-${Date.now()}.csv"`);
        res.send([headerLine, ...lines].join('\r\n'));
        return;
    }
    if (type === 'inventory') {
        const variants = await prisma_1.prisma.productVariant.findMany({
            include: { product: { select: { name: true, status: true, category: { select: { name: true } } } } },
            orderBy: { stockQuantity: 'asc' },
        });
        const csvRows = variants.map((v) => ({
            'Product Name': v.product.name,
            'Category': v.product.category.name,
            'Variant Label': v.packSizeLabel,
            'SKU': v.sku,
            'Price (₹)': v.price.toFixed(2),
            'Sale Price (₹)': v.salePrice ? v.salePrice.toFixed(2) : 'N/A',
            'Stock Quantity': v.stockQuantity,
            'Available': v.isAvailable ? 'YES' : 'NO',
            'Status': v.product.status,
        }));
        const headers = Object.keys(csvRows[0] || {}).map((k) => ({ key: k, label: k }));
        const headerLine = headers.map((h) => `"${h.label}"`).join(',');
        const lines = csvRows.map((r) => headers.map((h) => `"${String(r[h.key] ?? '').replace(/"/g, '""')}"`).join(','));
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="inventory-${Date.now()}.csv"`);
        res.send([headerLine, ...lines].join('\r\n'));
        return;
    }
    if (type === 'customers') {
        const customers = await prisma_1.prisma.customer.findMany({
            select: {
                fullName: true,
                email: true,
                phone: true,
                status: true,
                createdAt: true,
                _count: { select: { orders: true } },
            },
            orderBy: { createdAt: 'desc' },
        });
        const csvRows = customers.map((c) => ({
            'Full Name': c.fullName,
            'Email': c.email ?? 'N/A',
            'Phone': c.phone ?? 'N/A',
            'Status': c.status,
            'Total Orders': c._count.orders,
            'Joined At': c.createdAt.toISOString(),
        }));
        const headers = Object.keys(csvRows[0] || {}).map((k) => ({ key: k, label: k }));
        const headerLine = headers.map((h) => `"${h.label}"`).join(',');
        const lines = csvRows.map((r) => headers.map((h) => `"${String(r[h.key] ?? '').replace(/"/g, '""')}"`).join(','));
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="customers-${Date.now()}.csv"`);
        res.send([headerLine, ...lines].join('\r\n'));
        return;
    }
    throw new errors_1.BadRequestError('Invalid export type. Supported: orders, inventory, customers');
});
// Reviews Moderation
router.patch('/reviews/:id/moderate', (0, auth_1.requireAdminRole)('SUPPORT_AGENT'), (0, validate_1.validate)(schemas_1.adminReviewModerateSchema), async (req, res) => {
    const id = String(req.params.id);
    const { status } = req.body;
    const updated = await prisma_1.prisma.review.update({ where: { id }, data: { status } });
    await logAdminAction(req, 'MODERATE_REVIEW', 'Review', updated.id, { status });
    res.json({ success: true, data: updated });
});
router.post('/orders/:id/cancel', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const initiateRefund = req.body?.initiateRefund !== false;
    const result = await (0, refundService_1.cancelOrderAndInitiateRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
        initiateRefund,
    });
    await logAdminAction(req, 'CANCEL_ORDER_AND_REFUND', 'Order', orderId, {
        reason,
        initiateRefund,
        refundId: result.refund?.id || null,
        razorpayRefundId: result.refund?.razorpayRefundId || null,
    });
    res.json({ success: true, data: result });
});
router.post('/orders/:id/refund', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const refund = await (0, refundService_1.initiateOrderRefund)({
        orderId,
        actorId: `Admin (${req.admin.fullName})`,
        reason,
    });
    await logAdminAction(req, 'INITIATE_RAZORPAY_REFUND', 'Refund', refund.id, {
        orderId,
        razorpayRefundId: refund.razorpayRefundId,
        amount: refund.amount,
        status: refund.status,
    });
    res.json({ success: true, data: refund });
});
router.post('/orders/:id/refund/sync', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.id);
    const refund = await (0, refundService_1.syncRefundStatusForOrder)(orderId);
    res.json({ success: true, data: refund });
});
// Audit logs
router.get('/audit-logs', (0, auth_1.requireAdminRole)('SUPER_ADMIN'), async (_req, res) => {
    const logs = await prisma_1.prisma.auditLog.findMany({
        include: { admin: { select: { fullName: true, email: true, role: true } } },
        orderBy: { createdAt: 'desc' },
        take: 100,
    });
    res.json({ success: true, data: logs });
});
// ==========================================
// EKART DELIVERY MANAGEMENT & LOGISTICS
// ==========================================
const deliverySettingsSchema = zod_1.z.object({
    enabled: zod_1.z.boolean().optional(),
    pickupAlias: zod_1.z.string().trim().min(1).max(120).optional(),
    returnAlias: zod_1.z.string().trim().min(1).max(120).optional(),
    sellerName: zod_1.z.string().trim().min(1).max(120).optional(),
    sellerAddress: zod_1.z.string().trim().max(500).optional(),
    sellerGstTin: zod_1.z.string().trim().max(30).optional(),
    defaultServiceType: zod_1.z.enum(['SURFACE', 'EXPRESS']).optional(),
    defaultWeightGrams: zod_1.z.coerce.number().int().min(1).max(50000).optional(),
    outerPackagingWeightGrams: zod_1.z.coerce.number().int().min(0).max(10000).optional(),
    defaultLengthCm: zod_1.z.coerce.number().int().min(1).max(300).optional(),
    defaultWidthCm: zod_1.z.coerce.number().int().min(1).max(300).optional(),
    defaultHeightCm: zod_1.z.coerce.number().int().min(1).max(300).optional(),
    autoSyncEnabled: zod_1.z.boolean().optional(),
});
const bookEkartSchema = zod_1.z.object({
    serviceType: zod_1.z.enum(['SURFACE', 'EXPRESS']).optional(),
    lengthCm: zod_1.z.coerce.number().int().min(1).max(300).optional(),
    widthCm: zod_1.z.coerce.number().int().min(1).max(300).optional(),
    heightCm: zod_1.z.coerce.number().int().min(1).max(300).optional(),
    preferredDispatchDate: zod_1.z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    delayedDispatch: zod_1.z.boolean().optional(),
});
const schedulePickupSchema = zod_1.z.object({
    dispatchDate: zod_1.z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
const ndrActionSchema = zod_1.z.object({
    action: zod_1.z.enum(['Re-Attempt', 'RTO']),
    date: zod_1.z.coerce.number().int().positive().optional(),
    phone: zod_1.z.string().regex(/^\d{10}$/).optional(),
    address: zod_1.z.string().trim().min(5).max(400).optional(),
    instructions: zod_1.z.string().trim().max(300).optional(),
});
router.get('/delivery/overview', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (_req, res) => {
    const [awaitingApprovalCount, pickupScheduledCount, inTransitCount, deliveredCount, exceptionCount, failedBookingCount, config,] = await Promise.all([
        prisma_1.prisma.order.count({
            where: {
                isArchived: false,
                status: 'PACKED',
                OR: [
                    { shipment: { is: null } },
                    { shipment: { is: { ekartTrackingId: null } } },
                    { shipment: { is: { status: { in: ['PENDING', 'FAILED'] } } } },
                ],
            },
        }),
        prisma_1.prisma.shipment.count({ where: { order: { isArchived: false }, status: { in: ['MANIFESTED', 'PICKUP_SCHEDULED'] } } }),
        prisma_1.prisma.shipment.count({ where: { order: { isArchived: false }, status: { in: ['IN_TRANSIT', 'OUT_FOR_DELIVERY'] } } }),
        prisma_1.prisma.shipment.count({ where: { order: { isArchived: false }, status: 'DELIVERED' } }),
        prisma_1.prisma.shipment.count({ where: { order: { isArchived: false }, status: { in: ['NDR', 'RTO_INITIATED', 'RTO_DELIVERED', 'RETURNED'] } } }),
        prisma_1.prisma.shipment.count({ where: { order: { isArchived: false }, status: 'FAILED' } }),
        (0, shipmentSyncService_1.getOrCreateDeliveryConfig)(),
    ]);
    res.json({
        success: true,
        data: {
            stats: {
                awaitingApprovalCount,
                pickupScheduledCount,
                inTransitCount,
                deliveredCount,
                exceptionCount,
                failedBookingCount,
            },
            ekart: (0, ekartService_1.getEkartConfigStatus)(),
            config,
        },
    });
});
router.get('/delivery/settings', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (_req, res) => {
    const config = await (0, shipmentSyncService_1.getOrCreateDeliveryConfig)();
    res.json({
        success: true,
        data: {
            config,
            ekart: (0, ekartService_1.getEkartConfigStatus)(),
        },
    });
});
router.patch('/delivery/settings', (0, auth_1.requireAdminRole)('SUPER_ADMIN'), async (req, res) => {
    const parsed = deliverySettingsSchema.safeParse(req.body);
    if (!parsed.success) {
        throw new errors_1.BadRequestError('Invalid delivery settings payload');
    }
    await (0, shipmentSyncService_1.getOrCreateDeliveryConfig)();
    const updated = await prisma_1.prisma.deliveryConfig.update({
        where: { id: 'ekart' },
        data: parsed.data,
    });
    await logAdminAction(req, 'UPDATE_DELIVERY_SETTINGS', 'DeliveryConfig', 'ekart', parsed.data);
    res.json({ success: true, data: updated });
});
router.post('/delivery/test-connection', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (_req, res) => {
    await (0, shipmentSyncService_1.getOrCreateDeliveryConfig)();
    if (!(0, ekartService_1.isEkartConfigured)()) {
        await prisma_1.prisma.deliveryConfig.update({
            where: { id: 'ekart' },
            data: {
                lastConnectionStatus: 'NOT_CONFIGURED',
                lastConnectionChecked: new Date(),
                lastConnectionError: 'EKART_CLIENT_ID, EKART_USERNAME, or EKART_PASSWORD missing in backend/.env',
            },
        });
        return res.json({
            success: true,
            data: {
                ok: false,
                message: 'Ekart credentials are not configured in backend environment variables.',
            },
        });
    }
    try {
        const result = await (0, ekartService_1.testEkartConnection)();
        await prisma_1.prisma.deliveryConfig.update({
            where: { id: 'ekart' },
            data: {
                lastConnectionStatus: result.ok ? 'CONNECTED' : 'ERROR',
                lastConnectionChecked: new Date(),
                lastConnectionError: result.ok ? null : result.message,
            },
        });
        res.json({ success: true, data: result });
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : 'Connection test failed';
        await prisma_1.prisma.deliveryConfig.update({
            where: { id: 'ekart' },
            data: {
                lastConnectionStatus: 'ERROR',
                lastConnectionChecked: new Date(),
                lastConnectionError: msg,
            },
        });
        res.json({ success: true, data: { ok: false, message: msg } });
    }
});
router.get('/delivery/shipments', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const tab = String(req.query.tab || 'all');
    const search = String(req.query.search || '').trim();
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const where = {
        isArchived: false,
        status: { in: ['PENDING', 'CONFIRMED', 'PACKED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'] },
    };
    if (tab === 'awaiting_approval') {
        where.status = 'PACKED';
        where.OR = [
            { shipment: { is: null } },
            { shipment: { is: { ekartTrackingId: null } } },
            { shipment: { is: { status: { in: ['PENDING', 'FAILED'] } } } },
        ];
    }
    else if (tab === 'new_orders') {
        where.status = { in: ['PENDING', 'CONFIRMED'] };
    }
    else if (tab === 'ready_to_ship') {
        where.status = 'CONFIRMED';
    }
    else if (tab === 'booked') {
        where.shipment = { is: { status: { in: ['MANIFESTED', 'PICKUP_SCHEDULED'] } } };
    }
    else if (tab === 'in_transit') {
        where.shipment = { is: { status: { in: ['IN_TRANSIT', 'OUT_FOR_DELIVERY'] } } };
    }
    else if (tab === 'exceptions') {
        where.shipment = { is: { status: { in: ['NDR', 'RTO_INITIATED', 'RTO_DELIVERED', 'RETURNED', 'FAILED', 'CANCELLED'] } } };
    }
    else if (tab === 'delivered') {
        where.shipment = { is: { status: 'DELIVERED' } };
    }
    if (search) {
        where.AND = [
            {
                OR: [
                    { orderNumber: { contains: search, mode: 'insensitive' } },
                    { customerNameSnapshot: { contains: search, mode: 'insensitive' } },
                    { customerPhoneSnapshot: { contains: search, mode: 'insensitive' } },
                    { shipment: { is: { trackingNumber: { contains: search, mode: 'insensitive' } } } },
                    { shipment: { is: { awbNumber: { contains: search, mode: 'insensitive' } } } },
                    { shipment: { is: { ekartTrackingId: { contains: search, mode: 'insensitive' } } } },
                ],
            },
        ];
    }
    const [items, total, config] = await Promise.all([
        prisma_1.prisma.order.findMany({
            where,
            include: {
                items: true,
                shipment: {
                    include: {
                        events: { orderBy: { eventTime: 'desc' }, take: 20 },
                        attempts: { orderBy: { createdAt: 'desc' }, take: 10 },
                    },
                },
            },
            orderBy: { createdAt: 'desc' },
            skip: (page - 1) * limit,
            take: limit,
        }),
        prisma_1.prisma.order.count({ where }),
        (0, shipmentSyncService_1.getOrCreateDeliveryConfig)(),
    ]);
    const enrichedItems = items.map((o) => ({
        ...o,
        calculatedWeight: (0, weightCalculator_1.calculateOrderShipmentWeight)(o.items, config.outerPackagingWeightGrams),
    }));
    res.json({
        success: true,
        data: enrichedItems,
        meta: {
            total,
            page,
            limit,
            totalPages: Math.max(1, Math.ceil(total / limit)),
        },
    });
});
router.post('/delivery/orders/:orderId/book-ekart', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.orderId);
    const parsed = bookEkartSchema.safeParse(req.body || {});
    if (!parsed.success) {
        throw new errors_1.BadRequestError('Invalid Ekart booking payload');
    }
    const shipment = await (0, shipmentSyncService_1.bookOrderWithEkart)({
        orderId,
        adminId: req.admin.id,
        ...parsed.data,
    });
    await logAdminAction(req, 'BOOK_EKART_SHIPMENT', 'Shipment', shipment.id, {
        orderId,
        ekartTrackingId: shipment.ekartTrackingId,
        awbNumber: shipment.awbNumber,
    });
    res.json({ success: true, data: shipment });
});
router.post('/delivery/orders/:orderId/schedule-pickup', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.orderId);
    const parsed = schedulePickupSchema.safeParse(req.body);
    if (!parsed.success) {
        throw new errors_1.BadRequestError('Valid dispatchDate (YYYY-MM-DD) is required');
    }
    const shipment = await (0, shipmentSyncService_1.scheduleEkartPickupForOrder)(orderId, parsed.data.dispatchDate, req.admin.id);
    await logAdminAction(req, 'SCHEDULE_EKART_PICKUP', 'Shipment', shipment.id, parsed.data);
    res.json({ success: true, data: shipment });
});
router.get('/delivery/orders/:orderId/label', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.orderId);
    const shipment = await prisma_1.prisma.shipment.findUnique({ where: { orderId } });
    if (!shipment || !shipment.ekartTrackingId) {
        throw new errors_1.NotFoundError('No Ekart shipment found for this order');
    }
    const label = await (0, ekartService_1.downloadEkartLabel)([shipment.ekartTrackingId], false);
    if (!label.buffer) {
        throw new errors_1.BadRequestError('Ekart did not return a PDF label');
    }
    res.setHeader('Content-Type', label.contentType || 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="ekart-label-${shipment.ekartTrackingId}.pdf"`);
    res.send(label.buffer);
});
router.post('/delivery/orders/:orderId/manifest', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.orderId);
    const shipment = await (0, shipmentSyncService_1.generateManifestForOrder)(orderId, req.admin.id);
    await logAdminAction(req, 'GENERATE_EKART_MANIFEST', 'Shipment', shipment.id, {
        manifestNumber: shipment.manifestNumber,
    });
    res.json({ success: true, data: shipment });
});
router.post('/delivery/orders/:orderId/sync-tracking', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.orderId);
    const shipment = await (0, shipmentSyncService_1.syncEkartTrackingForOrder)(orderId);
    res.json({ success: true, data: shipment });
});
router.post('/delivery/orders/:orderId/cancel', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.orderId);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const shipment = await (0, shipmentSyncService_1.cancelEkartShipmentForOrder)(orderId, req.admin.id, reason);
    await logAdminAction(req, 'CANCEL_EKART_SHIPMENT', 'Shipment', shipment.id, { reason });
    res.json({ success: true, data: shipment });
});
router.post('/delivery/orders/:orderId/ndr', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (req, res) => {
    const orderId = String(req.params.orderId);
    const parsed = ndrActionSchema.safeParse(req.body);
    if (!parsed.success) {
        throw new errors_1.BadRequestError('Invalid NDR action payload');
    }
    const shipment = await (0, shipmentSyncService_1.handleEkartNdrForOrder)(orderId, req.admin.id, parsed.data);
    await logAdminAction(req, 'SUBMIT_EKART_NDR', 'Shipment', shipment.id, parsed.data);
    res.json({ success: true, data: shipment });
});
router.post('/delivery/sync-active', (0, auth_1.requireAdminRole)('ORDER_MANAGER'), async (_req, res) => {
    const data = await (0, shipmentSyncService_1.reconcileActiveEkartShipments)();
    res.json({
        success: true,
        data,
    });
});
exports.default = router;
