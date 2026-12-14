import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import { applyRazorpayRefundSnapshot } from '../services/refundService';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import { requireCustomerAuth } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { verifyPaymentSchema } from '../validators/schemas';
import { BadRequestError, ForbiddenError, NotFoundError } from '../utils/errors';
import {
  createRazorpayOrder,
  fetchRazorpayPayment,
  getPaymentConfigurationStatus,
  isRazorpayConfigured,
  verifyRazorpaySignature,
  verifyRazorpayWebhookSignature,
} from '../services/paymentGateway';
import { env } from '../config/env';

const router = Router();

router.get('/configuration-status', (_req: Request, res: Response) => {
  res.json({ success: true, data: getPaymentConfigurationStatus() });
});

router.post('/create-gateway-order', requireCustomerAuth, async (req: Request, res: Response) => {
  const { orderId } = req.body as { orderId?: string };
  if (!orderId) throw new BadRequestError('orderId is required');

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { payments: { orderBy: { createdAt: 'desc' } } },
  });
  if (!order) throw new NotFoundError('Order not found');
  if (order.customerId !== req.customer!.id) {
    throw new ForbiddenError('Not authorized to pay for this order');
  }
  if (order.paymentMethod === 'COD') {
    throw new BadRequestError('Cash on Delivery orders do not require online payment gateway checkout');
  }
  if (order.paymentStatus === 'CAPTURED') {
    throw new BadRequestError('Order payment has already been captured');
  }
  if (order.status === 'CANCELLED' || order.status === 'REFUNDED') {
    throw new BadRequestError('Cannot initiate payment for a cancelled or refunded order');
  }

  // Idempotent reuse of an existing PENDING Razorpay gateway order for retries
  const existingPending = order.payments.find(
    (p) => p.provider === 'razorpay' && p.status === 'PENDING' && p.gatewayOrderId && p.amount === order.totalAmount
  );
  if (existingPending && existingPending.gatewayOrderId && isRazorpayConfigured()) {
    return res.json({
      success: true,
      data: {
        provider: 'razorpay' as const,
        gatewayOrderId: existingPending.gatewayOrderId,
        amountPaise: Math.round(order.totalAmount * 100),
        currency: 'INR' as const,
        keyId: env.RAZORPAY_KEY_ID,
        isConfigured: true,
        mode: env.RAZORPAY_MODE,
      },
    });
  }

  const gatewayOrder = await createRazorpayOrder(order.orderNumber, order.totalAmount);

  await prisma.payment.create({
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

router.post('/verify', requireCustomerAuth, validate(verifyPaymentSchema), async (req: Request, res: Response) => {
  if (!isRazorpayConfigured()) {
    throw new BadRequestError('Online payments are not configured yet.');
  }
  const { orderId, razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;

  const existingOrder = await prisma.order.findUnique({ where: { id: orderId } });
  if (!existingOrder) throw new NotFoundError('Order not found');
  if (existingOrder.customerId !== req.customer!.id) {
    throw new ForbiddenError('Not authorized to verify this payment');
  }
  if (existingOrder.paymentMethod === 'COD') {
    throw new BadRequestError('COD orders cannot be verified as Razorpay online payments');
  }
  if (existingOrder.paymentStatus === 'CAPTURED') {
    return res.json({ success: true, data: existingOrder });
  }

  const gatewayPayment = await prisma.payment.findFirst({
    where: { orderId, gatewayOrderId: razorpayOrderId },
  });
  if (!gatewayPayment) {
    throw new BadRequestError('Payment order reference does not match this order');
  }

  const isValid = verifyRazorpaySignature(razorpayOrderId, razorpayPaymentId, razorpaySignature);
  if (!isValid) {
    throw new BadRequestError('Invalid payment signature');
  }

  // Verify actual payment status & amount directly from Razorpay Orders/Payments API
  const rzpPayment = await fetchRazorpayPayment(razorpayPaymentId);
  if (rzpPayment.order_id !== razorpayOrderId) {
    throw new BadRequestError('Razorpay payment does not belong to the expected order');
  }
  if (rzpPayment.amount !== Math.round(existingOrder.totalAmount * 100)) {
    throw new BadRequestError('Captured payment amount does not match order total');
  }
  if (rzpPayment.status !== 'captured') {
    throw new BadRequestError(`Payment is not captured yet (status: ${rzpPayment.status})`);
  }

  const txResults = await prisma.$transaction([
    prisma.payment.updateMany({
      where: { orderId, gatewayOrderId: razorpayOrderId },
      data: {
        transactionId: razorpayPaymentId,
        signature: razorpaySignature,
        status: 'CAPTURED',
        paidAt: new Date(),
        rawPayload: rzpPayment as unknown as Prisma.InputJsonValue,
      },
    }),
    prisma.order.update({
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

router.post('/mark-failed', requireCustomerAuth, async (req: Request, res: Response) => {
  const { orderId, razorpayOrderId, reason } = req.body as {
    orderId?: string;
    razorpayOrderId?: string;
    reason?: string;
  };
  if (!orderId) throw new BadRequestError('orderId is required');

  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new NotFoundError('Order not found');
  if (order.customerId !== req.customer!.id) {
    throw new ForbiddenError('Not authorized');
  }
  if (order.paymentStatus === 'CAPTURED') {
    return res.json({ success: true, data: order });
  }

  await prisma.$transaction([
    prisma.payment.updateMany({
      where: {
        orderId,
        ...(razorpayOrderId ? { gatewayOrderId: razorpayOrderId } : {}),
        status: 'PENDING',
      },
      data: {
        status: 'FAILED',
        rawPayload: { failureReason: reason || 'Payment failed or cancelled by customer' } as Prisma.InputJsonValue,
      },
    }),
    prisma.order.update({
      where: { id: orderId },
      data: { paymentStatus: 'FAILED' },
    }),
  ]);

  res.json({ success: true });
});

router.post('/webhook', async (req: Request, res: Response) => {
  const signature = req.headers['x-razorpay-signature'] as string | undefined;
  if (!signature) throw new BadRequestError('Missing webhook signature');

  const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body);
  if (!verifyRazorpayWebhookSignature(rawBody, signature)) {
    throw new BadRequestError('Invalid webhook signature');
  }

  const event = req.body as {
    event?: string;
    payload?: {
      payment?: {
        entity?: {
          id: string;
          order_id: string;
          amount?: number;
          error_description?: string | null;
          error_reason?: string | null;
        };
      };
      refund?: {
        entity?: {
          id: string;
          payment_id: string;
          amount: number;
          currency: string;
          status: 'pending' | 'processed' | 'failed';
        };
      };
      order?: { entity?: { id: string; amount_paid?: number } };
    };
  };

  const payloadHash = crypto.createHash('sha256').update(rawBody).digest('hex');
  const externalEventId = (req.headers['x-razorpay-event-id'] as string | undefined) || undefined;
  if (externalEventId) {
    const existingLog = await prisma.webhookEventLog.findUnique({ where: { externalEventId } });
    if (existingLog) {
      return res.json({ success: true, received: true, duplicate: true });
    }
  }

  if (
    (event.event === 'payment.captured' || event.event === 'order.paid') &&
    event.payload?.payment?.entity
  ) {
    const entity = event.payload.payment.entity;
    const payment = await prisma.payment.findFirst({ where: { gatewayOrderId: entity.order_id } });
    if (!payment) {
      return res.json({ success: true, received: true, ignored: 'Unknown gateway order' });
    }
    if (payment.status === 'CAPTURED') {
      return res.json({ success: true, received: true, duplicate: true });
    }

    await prisma.$transaction([
      prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: 'CAPTURED',
          transactionId: entity.id,
          paidAt: new Date(),
          rawPayload: entity as unknown as Prisma.InputJsonValue,
        },
      }),
      prisma.order.update({
        where: { id: payment.orderId },
        data: { status: 'CONFIRMED', paymentStatus: 'CAPTURED' },
      }),
    ]);
  } else if (event.event === 'payment.failed' && event.payload?.payment?.entity) {
    const entity = event.payload.payment.entity;
    const payment = await prisma.payment.findFirst({ where: { gatewayOrderId: entity.order_id } });
    if (payment && payment.status !== 'CAPTURED') {
      const failureReason = entity.error_description || entity.error_reason || 'Payment failed';
      await prisma.$transaction([
        prisma.payment.update({
          where: { id: payment.id },
          data: {
            status: 'FAILED',
            transactionId: entity.id,
            rawPayload: {
              ...entity,
              failureReason,
            } as unknown as Prisma.InputJsonValue,
          },
        }),
        prisma.order.update({
          where: { id: payment.orderId },
          data: { paymentStatus: 'FAILED' },
        }),
      ]);
    }
  } else if (
    (event.event === 'refund.created' ||
      event.event === 'refund.processed' ||
      event.event === 'refund.failed') &&
    event.payload?.refund?.entity
  ) {
    const rEntity = event.payload.refund.entity;
    const refund = await prisma.refund.findFirst({
      where: {
        OR: [{ razorpayRefundId: rEntity.id }, { razorpayPaymentId: rEntity.payment_id }],
      },
      orderBy: { createdAt: 'desc' },
    });
    if (refund) {
      await applyRazorpayRefundSnapshot(refund.id, rEntity, 'razorpay:webhook');
    }
  }

  await prisma.webhookEventLog
    .create({
      data: {
        provider: 'razorpay',
        eventType: event.event || 'unknown',
        ...(externalEventId ? { externalEventId } : {}),
        payloadHash,
        status: 'PROCESSED',
        referenceId:
          event.payload?.refund?.entity?.id ||
          event.payload?.payment?.entity?.id ||
          null,
      },
    })
    .catch(() => {});

  res.json({ success: true, received: true });
});

export default router;
