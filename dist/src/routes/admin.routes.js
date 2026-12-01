"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const multer_1 = __importDefault(require("multer"));
const prisma_1 = require("../config/prisma");
const auth_1 = require("../middleware/auth");
const validate_1 = require("../middleware/validate");
const schemas_1 = require("../validators/schemas");
const storageProvider_1 = require("../services/storageProvider");
const errors_1 = require("../utils/errors");
const shippingProvider_1 = require("../services/shippingProvider");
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
router.get('/dashboard/summary', async (_req, res) => {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    // Sequential execution to cleanly reuse the single connection pool socket
    const orderStatusCounts = await prisma_1.prisma.order.groupBy({
        by: ['status'],
        _count: { id: true },
    });
    const productStatusCounts = await prisma_1.prisma.product.groupBy({
        by: ['status'],
        _count: { id: true },
    });
    const ordersToday = await prisma_1.prisma.order.count({
        where: { createdAt: { gte: startOfDay } },
    });
    const totalCustomers = await prisma_1.prisma.customer.count();
    const variants = await prisma_1.prisma.productVariant.findMany({
        select: { stockQuantity: true },
    });
    const nonCancelledOrders = await prisma_1.prisma.order.findMany({
        where: { status: { notIn: ['CANCELLED', 'REFUNDED'] } },
        select: {
            totalAmount: true,
            paymentMethod: true,
            paymentStatus: true,
        },
    });
    const capturedPaymentsSum = await prisma_1.prisma.payment.aggregate({
        where: { status: 'CAPTURED' },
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
    // Financial metrics
    const totalOrderValue = nonCancelledOrders.reduce((sum, o) => sum + o.totalAmount, 0);
    const collectedRevenue = capturedPaymentsSum._sum.amount || 0;
    const pendingCodRevenue = nonCancelledOrders
        .filter((o) => o.paymentMethod === 'COD' && o.paymentStatus !== 'CAPTURED')
        .reduce((sum, o) => sum + o.totalAmount, 0);
    const collectedCodRevenue = nonCancelledOrders
        .filter((o) => o.paymentMethod === 'COD' && o.paymentStatus === 'CAPTURED')
        .reduce((sum, o) => sum + o.totalAmount, 0);
    res.json({
        success: true,
        data: {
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
router.get('/dashboard/analytics', async (_req, res) => {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    thirtyDaysAgo.setHours(0, 0, 0, 0);
    const ordersLast30Days = await prisma_1.prisma.order.findMany({
        where: { createdAt: { gte: thirtyDaysAgo } },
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
            },
        },
        select: {
            productName: true,
            quantity: true,
            lineTotal: true,
        },
        take: 200,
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
    const salesByDayMap = {};
    for (let i = 29; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const key = d.toISOString().split('T')[0];
        salesByDayMap[key] = { date: key, orders: 0, revenue: 0 };
    }
    for (const order of ordersLast30Days) {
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
    res.json({
        success: true,
        data: products,
        meta: {
            page: pageNum,
            limit: limitNum,
            total,
            totalPages: Math.ceil(total / limitNum),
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
    const existingSlug = await prisma_1.prisma.product.findUnique({ where: { slug: productData.slug } });
    if (existingSlug) {
        throw new errors_1.BadRequestError(`Product with slug "${productData.slug}" already exists`);
    }
    const product = await prisma_1.prisma.product.create({
        data: {
            ...productData,
            status: productData.status || 'ACTIVE',
            variants: {
                create: variants.map((v) => ({
                    sku: v.sku,
                    packSizeLabel: v.packSizeLabel,
                    weightGrams: v.weightGrams ?? null,
                    price: v.price,
                    salePrice: v.salePrice ?? null,
                    stockQuantity: v.stockQuantity ?? 0,
                    isAvailable: (Number(v.stockQuantity) || 0) > 0,
                    isDefault: Boolean(v.isDefault),
                })),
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
                            weightGrams: v.weightGrams ?? null,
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
                            weightGrams: v.weightGrams ?? null,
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
router.post('/products/:id/images', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), upload.single('image'), async (req, res) => {
    const id = String(req.params.id);
    const product = await prisma_1.prisma.product.findUnique({ where: { id } });
    if (!product)
        throw new errors_1.NotFoundError('Product not found');
    const stored = await (0, storageProvider_1.storeProductImage)(req.file);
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
router.delete('/products/:id/images/:imageId', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), async (req, res) => {
    const id = String(req.params.id);
    const imageId = String(req.params.imageId);
    const image = await prisma_1.prisma.productImage.findFirst({
        where: { id: imageId, productId: id },
    });
    if (!image)
        throw new errors_1.NotFoundError('Image not found');
    await prisma_1.prisma.productImage.delete({ where: { id: imageId } });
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
    const where = {};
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
                history: { orderBy: { createdAt: 'desc' } },
                customer: { select: { id: true, fullName: true, email: true, phone: true } },
            },
            orderBy: { createdAt: 'desc' },
            skip,
            take: limitNum,
        }),
        prisma_1.prisma.order.count({ where }),
    ]);
    res.json({
        success: true,
        data: orders,
        meta: {
            page: pageNum,
            limit: limitNum,
            total,
            totalPages: Math.ceil(total / limitNum),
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
// ==========================================
// CUSTOMER MANAGEMENT (PHASE 8)
// ==========================================
router.get('/customers', (0, auth_1.requireAdminRole)('SUPPORT_AGENT'), async (req, res) => {
    const { search, page = '1', limit = '50' } = req.query;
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
    const [customers, total] = await Promise.all([
        prisma_1.prisma.customer.findMany({
            where,
            select: {
                id: true,
                fullName: true,
                email: true,
                phone: true,
                status: true,
                createdAt: true,
                _count: { select: { orders: true, subscriptions: true } },
                orders: {
                    where: { status: { notIn: ['CANCELLED', 'REFUNDED'] } },
                    select: { totalAmount: true },
                },
            },
            orderBy: { createdAt: 'desc' },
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
            createdAt: c.createdAt,
            orderCount: c._count.orders,
            subscriptionCount: c._count.subscriptions,
            totalSpend,
        };
    });
    res.json({
        success: true,
        data: formatted,
        meta: {
            page: pageNum,
            limit: limitNum,
            total,
            totalPages: Math.ceil(total / limitNum),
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
            addresses: true,
            orders: {
                take: 20,
                orderBy: { createdAt: 'desc' },
                select: {
                    id: true,
                    orderNumber: true,
                    totalAmount: true,
                    status: true,
                    paymentMethod: true,
                    createdAt: true,
                },
            },
        },
    });
    if (!customer)
        throw new errors_1.NotFoundError('Customer not found');
    res.json({ success: true, data: customer });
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
            message: `${o.customerNameSnapshot} placed an order for ₹${(o.totalAmount / 100).toFixed(2)}.`,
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
router.delete('/coupons/:id', (0, auth_1.requireAdminRole)('CATALOG_MANAGER'), async (req, res) => {
    const id = String(req.params.id);
    const updated = await prisma_1.prisma.coupon.update({
        where: { id },
        data: { isActive: false },
    });
    await logAdminAction(req, 'DEACTIVATE_COUPON', 'Coupon', id);
    res.json({ success: true, data: updated });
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
            'Subtotal (₹)': (o.subtotalAmount / 100).toFixed(2),
            'Shipping (₹)': (o.shippingCharge / 100).toFixed(2),
            'Discount (₹)': (o.couponDiscount / 100).toFixed(2),
            'Total Amount (₹)': (o.totalAmount / 100).toFixed(2),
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
            'Price (₹)': (v.price / 100).toFixed(2),
            'Sale Price (₹)': v.salePrice ? (v.salePrice / 100).toFixed(2) : 'N/A',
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
// Audit logs
router.get('/audit-logs', (0, auth_1.requireAdminRole)('SUPER_ADMIN'), async (_req, res) => {
    const logs = await prisma_1.prisma.auditLog.findMany({
        include: { admin: { select: { fullName: true, email: true, role: true } } },
        orderBy: { createdAt: 'desc' },
        take: 100,
    });
    res.json({ success: true, data: logs });
});
exports.default = router;
