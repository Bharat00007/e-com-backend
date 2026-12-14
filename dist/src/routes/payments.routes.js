"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const crypto_1 = __importDefault(require("crypto"));
const express_1 = require("express");
const refundService_1 = require("../services/refundService");
const prisma_1 = require("../config/prisma");
const auth_1 = require("../middleware/auth");
const validate_1 = require("../middleware/validate");
const schemas_1 = require("../validators/schemas");
const errors_1 = require("../utils/errors");
const paymentGateway_1 = require("../services/paymentGateway");
const env_1 = require("../config/env");
const router = (0, express_1.Router)();
router.get('/configuration-status', (_req, res) => {
    res.json({ success: true, data: (0, paymentGateway_1.getPaymentConfigurationStatus)() });
});
router.post('/create-gateway-order', auth_1.requireCustomerAuth, async (req, res) => {
    const { orderId } = req.body;
    if (!orderId)
        throw new errors_1.BadRequestError('orderId is required');
    const order = await prisma_1.prisma.order.findUnique({
        where: { id: orderId },
        include: { payments: { orderBy: { createdAt: 'desc' } } },
    });
    if (!order)
        throw new errors_1.NotFoundError('Order not found');
    if (order.customerId !== req.customer.id) {
        throw new errors_1.ForbiddenError('Not authorized to pay for this order');
    }
    if (order.paymentMethod === 'COD') {
        throw new errors_1.BadRequestError('Cash on Delivery orders do not require online payment gateway checkout');
    }
    if (order.paymentStatus === 'CAPTURED') {
        throw new errors_1.BadRequestError('Order payment has already been captured');
    }
    if (order.status === 'CANCELLED' || order.status === 'REFUNDED') {
        throw new errors_1.BadRequestError('Cannot initiate payment for a cancelled or refunded order');
    }
    // Idempotent reuse of an existing PENDING Razorpay gateway order for retries
    const existingPending = order.payments.find((p) => p.provider === 'razorpay' && p.status === 'PENDING' && p.gatewayOrderId && p.amount === order.totalAmount);
    if (existingPending && existingPending.gatewayOrderId && (0, paymentGateway_1.isRazorpayConfigured)()) {
        return res.json({
            success: true,
            data: {
                provider: 'razorpay',
                gatewayOrderId: existingPending.gatewayOrderId,
                amountPaise: Math.round(order.totalAmount * 100),
                currency: 'INR',
                keyId: env_1.env.RAZORPAY_KEY_ID,
                isConfigured: true,
                mode: env_1.env.RAZORPAY_MODE,
            },
        });
    }
    const gatewayOrder = await (0, paymentGateway_1.createRazorpayOrder)(order.orderNumber, order.totalAmount);
    await prisma_1.prisma.payment.create({
        data: {
            orderId: order.id,
            provider: 'razorpay',
            gatewayOrderId: gatewayOrder.gatewayOrderId,
            amount: order.totalAmount,
            status: 'PENDING',
        },
    });
    res.json({ success: true, data: gatewayOrder });
});
router.post('/verify', auth_1.requireCustomerAuth, (0, validate_1.validate)(schemas_1.verifyPaymentSchema), async (req, res) => {
    if (!(0, paymentGateway_1.isRazorpayConfigured)()) {
        throw new errors_1.BadRequestError('Online payments are not configured yet.');
    }
    const { orderId, razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;
    const existingOrder = await prisma_1.prisma.order.findUnique({ where: { id: orderId } });
    if (!existingOrder)
        throw new errors_1.NotFoundError('Order not found');
    if (existingOrder.customerId !== req.customer.id) {
        throw new errors_1.ForbiddenError('Not authorized to verify this payment');
    }
    if (existingOrder.paymentMethod === 'COD') {
        throw new errors_1.BadRequestError('COD orders cannot be verified as Razorpay online payments');
    }
    if (existingOrder.paymentStatus === 'CAPTURED') {
        return res.json({ success: true, data: existingOrder });
    }
    const gatewayPayment = await prisma_1.prisma.payment.findFirst({
        where: { orderId, gatewayOrderId: razorpayOrderId },
    });
    if (!gatewayPayment) {
        throw new errors_1.BadRequestError('Payment order reference does not match this order');
    }
    const isValid = (0, paymentGateway_1.verifyRazorpaySignature)(razorpayOrderId, razorpayPaymentId, razorpaySignature);
    if (!isValid) {
        throw new errors_1.BadRequestError('Invalid payment signature');
    }
    // Verify actual payment status & amount directly from Razorpay Orders/Payments API
    const rzpPayment = await (0, paymentGateway_1.fetchRazorpayPayment)(razorpayPaymentId);
    if (rzpPayment.order_id !== razorpayOrderId) {
        throw new errors_1.BadRequestError('Razorpay payment does not belong to the expected order');
    }
    if (rzpPayment.amount !== Math.round(existingOrder.totalAmount * 100)) {
        throw new errors_1.BadRequestError('Captured payment amount does not match order total');
    }
    if (rzpPayment.status !== 'captured') {
        throw new errors_1.BadRequestError(`Payment is not captured yet (status: ${rzpPayment.status})`);
    }
    const txResults = await prisma_1.prisma.$transaction([
        prisma_1.prisma.payment.updateMany({
            where: { orderId, gatewayOrderId: razorpayOrderId },
            data: {
                transactionId: razorpayPaymentId,
                signature: razorpaySignature,
                status: 'CAPTURED',
                paidAt: new Date(),
                rawPayload: rzpPayment,
            },
        }),
        prisma_1.prisma.order.update({
            where: { id: orderId },
            data: {
                status: 'CONFIRMED',
                paymentStatus: 'CAPTURED',
                history: {
                    create: { status: 'CONFIRMED', note: `Payment verified (${razorpayPaymentId})` },
                },
            },
        }),
    ]);
    const order = txResults[1];
    res.json({ success: true, data: order });
});
router.post('/mark-failed', auth_1.requireCustomerAuth, async (req, res) => {
    const { orderId, razorpayOrderId, reason } = req.body;
    if (!orderId)
        throw new errors_1.BadRequestError('orderId is required');
    const order = await prisma_1.prisma.order.findUnique({ where: { id: orderId } });
    if (!order)
        throw new errors_1.NotFoundError('Order not found');
    if (order.customerId !== req.customer.id) {
        throw new errors_1.ForbiddenError('Not authorized');
    }
    if (order.paymentStatus === 'CAPTURED') {
        return res.json({ success: true, data: order });
    }
    await prisma_1.prisma.$transaction([
        prisma_1.prisma.payment.updateMany({
            where: {
                orderId,
                ...(razorpayOrderId ? { gatewayOrderId: razorpayOrderId } : {}),
                status: 'PENDING',
            },
            data: {
                status: 'FAILED',
                rawPayload: { failureReason: reason || 'Payment failed or cancelled by customer' },
            },
        }),
        prisma_1.prisma.order.update({
            where: { id: orderId },
            data: { paymentStatus: 'FAILED' },
        }),
    ]);
    res.json({ success: true });
});
router.post('/webhook', async (req, res) => {
    const signature = req.headers['x-razorpay-signature'];
    if (!signature)
        throw new errors_1.BadRequestError('Missing webhook signature');
    const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body);
    if (!(0, paymentGateway_1.verifyRazorpayWebhookSignature)(rawBody, signature)) {
        throw new errors_1.BadRequestError('Invalid webhook signature');
    }
    const event = req.body;
    const payloadHash = crypto_1.default.createHash('sha256').update(rawBody).digest('hex');
    const externalEventId = req.headers['x-razorpay-event-id'] || undefined;
    if (externalEventId) {
        const existingLog = await prisma_1.prisma.webhookEventLog.findUnique({ where: { externalEventId } });
        if (existingLog) {
            return res.json({ success: true, received: true, duplicate: true });
        }
    }
    if ((event.event === 'payment.captured' || event.event === 'order.paid') &&
        event.payload?.payment?.entity) {
        const entity = event.payload.payment.entity;
        const payment = await prisma_1.prisma.payment.findFirst({ where: { gatewayOrderId: entity.order_id } });
        if (!payment) {
            return res.json({ success: true, received: true, ignored: 'Unknown gateway order' });
        }
        if (payment.status === 'CAPTURED') {
            return res.json({ success: true, received: true, duplicate: true });
        }
        await prisma_1.prisma.$transaction([
            prisma_1.prisma.payment.update({
                where: { id: payment.id },
                data: {
                    status: 'CAPTURED',
                    transactionId: entity.id,
                    paidAt: new Date(),
                    rawPayload: entity,
                },
            }),
            prisma_1.prisma.order.update({
                where: { id: payment.orderId },
                data: { status: 'CONFIRMED', paymentStatus: 'CAPTURED' },
            }),
        ]);
    }
    else if (event.event === 'payment.failed' && event.payload?.payment?.entity) {
        const entity = event.payload.payment.entity;
        const payment = await prisma_1.prisma.payment.findFirst({ where: { gatewayOrderId: entity.order_id } });
        if (payment && payment.status !== 'CAPTURED') {
            const failureReason = entity.error_description || entity.error_reason || 'Payment failed';
            await prisma_1.prisma.$transaction([
                prisma_1.prisma.payment.update({
                    where: { id: payment.id },
                    data: {
                        status: 'FAILED',
                        transactionId: entity.id,
                        rawPayload: {
                            ...entity,
                            failureReason,
                        },
                    },
                }),
                prisma_1.prisma.order.update({
                    where: { id: payment.orderId },
                    data: { paymentStatus: 'FAILED' },
                }),
            ]);
        }
    }
    else if ((event.event === 'refund.created' ||
        event.event === 'refund.processed' ||
        event.event === 'refund.failed') &&
        event.payload?.refund?.entity) {
        const rEntity = event.payload.refund.entity;
        const refund = await prisma_1.prisma.refund.findFirst({
            where: {
                OR: [{ razorpayRefundId: rEntity.id }, { razorpayPaymentId: rEntity.payment_id }],
            },
            orderBy: { createdAt: 'desc' },
        });
        if (refund) {
            await (0, refundService_1.applyRazorpayRefundSnapshot)(refund.id, rEntity, 'razorpay:webhook');
        }
    }
    await prisma_1.prisma.webhookEventLog
        .create({
        data: {
            provider: 'razorpay',
            eventType: event.event || 'unknown',
            ...(externalEventId ? { externalEventId } : {}),
            payloadHash,
            status: 'PROCESSED',
            referenceId: event.payload?.refund?.entity?.id ||
                event.payload?.payment?.entity?.id ||
                null,
        },
    })
        .catch(() => { });
    res.json({ success: true, received: true });
});
exports.default = router;
