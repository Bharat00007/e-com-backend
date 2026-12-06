"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ekartWebhookHandler = ekartWebhookHandler;
const express_1 = require("express");
const prisma_1 = require("../config/prisma");
const auth_1 = require("../middleware/auth");
const shippingProvider_1 = require("../services/shippingProvider");
const ekartService_1 = require("../services/ekartService");
const shipmentSyncService_1 = require("../services/shipmentSyncService");
const env_1 = require("../config/env");
const errors_1 = require("../utils/errors");
const router = (0, express_1.Router)();
router.get('/pincode/:code', async (req, res) => {
    const code = String(req.params.code);
    const result = await (0, shippingProvider_1.checkPincodeServiceability)(code);
    res.json({ success: true, data: result });
});
router.get('/track/:trackingNumber', auth_1.requireCustomerAuth, async (req, res) => {
    const trackingNumber = String(req.params.trackingNumber);
    const shipment = await prisma_1.prisma.shipment.findFirst({
        where: {
            OR: [{ trackingNumber }, { ekartTrackingId: trackingNumber }, { awbNumber: trackingNumber }],
        },
        select: {
            id: true,
            carrier: true,
            serviceType: true,
            trackingNumber: true,
            awbNumber: true,
            ekartTrackingId: true,
            carrierTrackingUrl: true,
            status: true,
            pickupScheduledDate: true,
            pickupConfirmedAt: true,
            estimatedDelivery: true,
            shippedAt: true,
            deliveredAt: true,
            cancelledAt: true,
            statusSource: true,
            lastSyncedAt: true,
            lastError: true,
            ndrStatus: true,
            deliveryAttempts: true,
            events: {
                orderBy: { eventTime: 'asc' },
                select: {
                    id: true,
                    status: true,
                    rawStatus: true,
                    description: true,
                    location: true,
                    ndrStatus: true,
                    eventTime: true,
                },
            },
            order: {
                select: { customerId: true, orderNumber: true, status: true, createdAt: true },
            },
        },
    });
    if (!shipment)
        throw new errors_1.NotFoundError('Shipment tracking record not found');
    if (shipment.order.customerId !== req.customer.id) {
        throw new errors_1.ForbiddenError('Not authorized to view tracking for this shipment');
    }
    res.json({ success: true, data: shipment });
});
async function ekartWebhookHandler(req, res) {
    const signature = (req.headers['x-ekart-signature'] ||
        req.headers['x-webhook-signature'] ||
        req.headers['x-hmac-sha256'] ||
        req.headers['x-signature']);
    if (!signature) {
        throw new errors_1.UnauthorizedError('Missing Ekart webhook signature');
    }
    const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body);
    if (!(0, ekartService_1.verifyEkartWebhookSignature)(rawBody, signature)) {
        throw new errors_1.UnauthorizedError('Invalid Ekart webhook signature');
    }
    if (!req.body || typeof req.body !== 'object') {
        throw new errors_1.BadRequestError('Invalid Ekart webhook payload');
    }
    const result = await (0, shipmentSyncService_1.processEkartWebhookPayload)(req.body);
    res.json({ success: true, ...result });
}
router.post('/ekart/webhook', ekartWebhookHandler);
// Scheduled reconciliation endpoint (e.g. Vercel Cron) — read-only Ekart tracking poll
router.get('/ekart/reconcile', async (req, res) => {
    const cronSecret = process.env.CRON_SECRET || env_1.env.EKART_WEBHOOK_SECRET;
    const authHeader = req.headers.authorization || '';
    const provided = authHeader.replace(/^Bearer\s+/i, '').trim() || String(req.headers['x-cron-secret'] || '');
    if (cronSecret && provided !== cronSecret) {
        throw new errors_1.UnauthorizedError('Invalid reconciliation secret');
    }
    const result = await (0, shipmentSyncService_1.reconcileActiveEkartShipments)();
    res.json({ success: true, data: result });
});
exports.default = router;
