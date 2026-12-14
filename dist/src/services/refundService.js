"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.cancelOrderAndInitiateRefund = cancelOrderAndInitiateRefund;
exports.initiateOrderRefund = initiateOrderRefund;
exports.applyRazorpayRefundSnapshot = applyRazorpayRefundSnapshot;
exports.syncRefundStatusForOrder = syncRefundStatusForOrder;
const prisma_1 = require("../config/prisma");
const errors_1 = require("../utils/errors");
const paymentGateway_1 = require("./paymentGateway");
const emailService_1 = require("./emailService");
const inFlightRefunds = new Set();
function mapRazorpayRefundStatus(status) {
    switch ((status || '').toLowerCase()) {
        case 'processed':
            return 'COMPLETED';
        case 'failed':
            return 'FAILED';
        case 'pending':
        default:
            return 'PROCESSING';
    }
}
async function cancelOrderAndInitiateRefund(options) {
    const order = await prisma_1.prisma.order.findUnique({
        where: { id: options.orderId },
        include: {
            payments: { orderBy: { createdAt: 'desc' } },
            refunds: { orderBy: { createdAt: 'desc' } },
            shipment: true,
        },
    });
    if (!order)
        throw new errors_1.NotFoundError('Order not found');
    if (['DELIVERED', 'REFUNDED'].includes(order.status)) {
        throw new errors_1.BadRequestError(`Cannot cancel an order in ${order.status} status.`);
    }
    const now = new Date();
    let updatedOrder = order;
    if (order.status !== 'CANCELLED') {
        updatedOrder = await prisma_1.prisma.$transaction(async (tx) => {
            const saved = await tx.order.update({
                where: { id: order.id },
                data: {
                    status: 'CANCELLED',
                    cancelledAt: now,
                    cancellationReason: options.reason || 'Order cancelled',
                    cancelledBy: options.actorId,
                },
                include: {
                    payments: { orderBy: { createdAt: 'desc' } },
                    refunds: { orderBy: { createdAt: 'desc' } },
                    shipment: true,
                },
            });
            await tx.orderStatusHistory.create({
                data: {
                    orderId: order.id,
                    status: 'CANCELLED',
                    note: options.reason || 'Order cancelled via authorized workflow',
                    updatedBy: options.actorId,
                },
            });
            return saved;
        });
        await (0, emailService_1.sendOrderCancellationEmail)({
            toEmail: order.customerEmailSnapshot,
            customerName: order.customerNameSnapshot,
            orderNumber: order.orderNumber,
            isPrepaid: order.paymentMethod !== 'COD' && order.paymentStatus === 'CAPTURED',
        }).catch(() => { });
    }
    let refundRecord = updatedOrder.refunds[0] || null;
    if (options.initiateRefund !== false &&
        updatedOrder.paymentMethod !== 'COD' &&
        updatedOrder.paymentStatus === 'CAPTURED') {
        refundRecord = await initiateOrderRefund({
            orderId: updatedOrder.id,
            actorId: options.actorId,
            reason: options.reason || 'Order cancelled',
        });
    }
    const finalOrder = await prisma_1.prisma.order.findUnique({
        where: { id: order.id },
        include: {
            items: true,
            payments: { orderBy: { createdAt: 'desc' } },
            refunds: { orderBy: { createdAt: 'desc' } },
            shipment: true,
            history: { orderBy: { createdAt: 'desc' } },
        },
    });
    return { order: finalOrder, refund: refundRecord };
}
async function initiateOrderRefund(options) {
    if (inFlightRefunds.has(options.orderId)) {
        throw new errors_1.ConflictError('A refund request is already in progress for this order.');
    }
    inFlightRefunds.add(options.orderId);
    try {
        const order = await prisma_1.prisma.order.findUnique({
            where: { id: options.orderId },
            include: {
                payments: { orderBy: { createdAt: 'desc' } },
                refunds: { orderBy: { createdAt: 'desc' } },
            },
        });
        if (!order)
            throw new errors_1.NotFoundError('Order not found');
        if (order.paymentMethod === 'COD') {
            throw new errors_1.BadRequestError('Cash on Delivery orders do not have an online payment to refund.');
        }
        // Idempotent duplicate protection: never issue a second refund if one is already active or completed
        const existingActive = order.refunds.find((r) => ['INITIATED', 'PROCESSING', 'COMPLETED'].includes(r.status));
        if (existingActive) {
            return existingActive;
        }
        const capturedPayment = order.payments.find((p) => p.provider === 'razorpay' && p.status === 'CAPTURED' && Boolean(p.transactionId));
        if (!capturedPayment || !capturedPayment.transactionId) {
            throw new errors_1.BadRequestError('No captured Razorpay payment found for this order.');
        }
        if (capturedPayment.refundId && order.paymentStatus === 'REFUNDED') {
            throw new errors_1.ConflictError('This payment has already been refunded.');
        }
        const amountPaise = Math.round(capturedPayment.amount * 100);
        let rzpRefund;
        try {
            rzpRefund = await (0, paymentGateway_1.createRazorpayRefund)(capturedPayment.transactionId, amountPaise, {
                receipt: `ref_${order.orderNumber}`,
                notes: {
                    orderId: order.id,
                    orderNumber: order.orderNumber,
                    reason: options.reason || 'Order cancelled',
                },
            });
        }
        catch (err) {
            const failMsg = err instanceof Error ? err.message : 'Razorpay refund request failed';
            await prisma_1.prisma.refund.create({
                data: {
                    orderId: order.id,
                    paymentId: capturedPayment.id,
                    provider: 'razorpay',
                    razorpayPaymentId: capturedPayment.transactionId,
                    amount: capturedPayment.amount,
                    amountPaise,
                    currency: 'INR',
                    status: 'FAILED',
                    reason: options.reason || 'Order cancelled',
                    failureReason: failMsg,
                    initiatedBy: options.actorId,
                    initiatedAt: new Date(),
                    lastSyncedAt: new Date(),
                },
            });
            throw err;
        }
        const mappedStatus = mapRazorpayRefundStatus(rzpRefund.status);
        const now = new Date();
        const savedRefund = await prisma_1.prisma.$transaction(async (tx) => {
            const created = await tx.refund.create({
                data: {
                    orderId: order.id,
                    paymentId: capturedPayment.id,
                    provider: 'razorpay',
                    razorpayRefundId: rzpRefund.id,
                    razorpayPaymentId: capturedPayment.transactionId,
                    amount: capturedPayment.amount,
                    amountPaise,
                    currency: 'INR',
                    status: mappedStatus,
                    reason: options.reason || 'Order cancelled',
                    initiatedBy: options.actorId,
                    initiatedAt: now,
                    completedAt: mappedStatus === 'COMPLETED' ? now : null,
                    lastSyncedAt: now,
                    rawResponse: rzpRefund,
                },
            });
            await tx.payment.update({
                where: { id: capturedPayment.id },
                data: {
                    refundId: rzpRefund.id,
                    refundAmount: capturedPayment.amount,
                    refundReason: options.reason || 'Order cancelled',
                    ...(mappedStatus === 'COMPLETED' ? { status: 'REFUNDED' } : {}),
                },
            });
            if (mappedStatus === 'COMPLETED') {
                await tx.order.update({
                    where: { id: order.id },
                    data: { status: 'REFUNDED', paymentStatus: 'REFUNDED' },
                });
            }
            await tx.orderStatusHistory.create({
                data: {
                    orderId: order.id,
                    status: mappedStatus === 'COMPLETED' ? 'REFUNDED' : order.status,
                    note: `Razorpay refund ${mappedStatus.toLowerCase()} (Ref: ${rzpRefund.id})`,
                    updatedBy: options.actorId,
                },
            });
            return created;
        });
        if (mappedStatus === 'COMPLETED') {
            await (0, emailService_1.sendRefundCompletedEmail)({
                toEmail: order.customerEmailSnapshot,
                customerName: order.customerNameSnapshot,
                orderNumber: order.orderNumber,
                amountInr: capturedPayment.amount,
                refundReference: rzpRefund.id,
            }).catch(() => { });
        }
        else if (mappedStatus !== 'FAILED') {
            await (0, emailService_1.sendRefundInitiatedEmail)({
                toEmail: order.customerEmailSnapshot,
                customerName: order.customerNameSnapshot,
                orderNumber: order.orderNumber,
                amountInr: capturedPayment.amount,
                refundReference: rzpRefund.id,
            }).catch(() => { });
        }
        return savedRefund;
    }
    finally {
        inFlightRefunds.delete(options.orderId);
    }
}
async function applyRazorpayRefundSnapshot(refundId, rzpRefund, actor = 'razorpay:sync') {
    const existing = await prisma_1.prisma.refund.findUnique({
        where: { id: refundId },
        include: { order: true },
    });
    if (!existing)
        throw new errors_1.NotFoundError('Refund record not found');
    const mappedStatus = mapRazorpayRefundStatus(rzpRefund.status);
    const now = new Date();
    const alreadyCompleted = existing.status === 'COMPLETED';
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        const saved = await tx.refund.update({
            where: { id: existing.id },
            data: {
                status: alreadyCompleted ? 'COMPLETED' : mappedStatus,
                completedAt: mappedStatus === 'COMPLETED' ? existing.completedAt ?? now : existing.completedAt,
                lastSyncedAt: now,
                rawResponse: rzpRefund,
            },
        });
        if (mappedStatus === 'COMPLETED' && !alreadyCompleted) {
            await tx.payment.update({
                where: { id: existing.paymentId },
                data: { status: 'REFUNDED' },
            });
            await tx.order.update({
                where: { id: existing.orderId },
                data: { status: 'REFUNDED', paymentStatus: 'REFUNDED' },
            });
            await tx.orderStatusHistory.create({
                data: {
                    orderId: existing.orderId,
                    status: 'REFUNDED',
                    note: `Razorpay refund completed (Ref: ${rzpRefund.id})`,
                    updatedBy: actor,
                },
            });
        }
        return saved;
    });
    if (mappedStatus === 'COMPLETED' && !alreadyCompleted) {
        await (0, emailService_1.sendRefundCompletedEmail)({
            toEmail: existing.order.customerEmailSnapshot,
            customerName: existing.order.customerNameSnapshot,
            orderNumber: existing.order.orderNumber,
            amountInr: existing.amount,
            refundReference: rzpRefund.id,
        }).catch(() => { });
    }
    return updated;
}
async function syncRefundStatusForOrder(orderId) {
    const refund = await prisma_1.prisma.refund.findFirst({
        where: { orderId },
        orderBy: { createdAt: 'desc' },
    });
    if (!refund || !refund.razorpayRefundId) {
        throw new errors_1.NotFoundError('No Razorpay refund found for this order');
    }
    const rzpRefund = await (0, paymentGateway_1.fetchRazorpayRefund)(refund.razorpayRefundId);
    return applyRazorpayRefundSnapshot(refund.id, rzpRefund, 'razorpay:poll');
}
