import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { env } from '../src/config/env';
import { cancelOrderAndInitiateRefund, initiateOrderRefund } from '../src/services/refundService';
import { processEkartWebhookPayload } from '../src/services/shipmentSyncService';

const app = createApp();

describe('Cancellation Sync & Razorpay Refund Workflow (15 Scenarios)', { timeout: 60000 }, () => {
  const ts = Date.now();
  const email = `cxl-ref-${ts}@example.com`;
  const phone = `91${String(ts).slice(-8)}`;
  let custId = '';
  const createdOrderIds: string[] = [];

  const origKeyId = env.RAZORPAY_KEY_ID;
  const origSecret = env.RAZORPAY_KEY_SECRET;
  const origWebhook = env.RAZORPAY_WEBHOOK_SECRET;
  const origMode = env.RAZORPAY_MODE;
  const origFetch = globalThis.fetch;

  beforeAll(async () => {
    const hash = await bcrypt.hash('CxlRef123!', 8);
    const cust = await prisma.customer.create({
      data: { email, fullName: 'CXL Ref Tester', phone, passwordHash: hash, emailVerified: true, status: 'ACTIVE' },
    });
    custId = cust.id;
  }, 30000);

  afterAll(async () => {
    globalThis.fetch = origFetch;
    env.RAZORPAY_KEY_ID = origKeyId;
    env.RAZORPAY_KEY_SECRET = origSecret;
    env.RAZORPAY_WEBHOOK_SECRET = origWebhook;
    env.RAZORPAY_MODE = origMode;

    for (const oid of createdOrderIds) {
      await prisma.refund.deleteMany({ where: { orderId: oid } }).catch(() => {});
      await prisma.payment.deleteMany({ where: { orderId: oid } }).catch(() => {});
      await prisma.shipment.deleteMany({ where: { orderId: oid } }).catch(() => {});
      await prisma.orderStatusHistory.deleteMany({ where: { orderId: oid } }).catch(() => {});
      await prisma.order.deleteMany({ where: { id: oid } }).catch(() => {});
    }
    if (custId) await prisma.customer.deleteMany({ where: { id: custId } }).catch(() => {});
  }, 30000);

  it('1. Ekart cancellation webhook syncs Shipment=CANCELLED without cancelling Order; duplicate webhook ignored', async () => {
    const trackId = `EK_CXL_${ts}`;
    const order = await prisma.order.create({
      data: {
        orderNumber: `SNC-CXL1-${ts}`,
        customer: { connect: { id: custId } },
        status: 'PACKED',
        paymentMethod: 'UPI',
        paymentStatus: 'CAPTURED',
        subtotalAmount: 448,
        shippingCharge: 0,
        taxAmount: 0,
        totalAmount: 448,
        customerNameSnapshot: 'CXL Ref Tester',
        customerEmailSnapshot: email,
        customerPhoneSnapshot: phone,
        shippingAddressSnapshot: { recipientName: 'CXL Ref Tester', phone, addressLine1: '101 St', city: 'Nagpur', state: 'MH', pincode: '440017' },
        shipment: {
          create: { provider: 'ekart', carrier: 'Ekart', status: 'MANIFESTED', trackingNumber: trackId, awbNumber: trackId, ekartTrackingId: trackId },
        },
        payments: {
          create: { provider: 'razorpay', gatewayOrderId: `order_c1_${ts}`, transactionId: `pay_c1_${ts}`, amount: 448, status: 'CAPTURED' },
        },
      },
    });
    createdOrderIds.push(order.id);

    const res1 = await processEkartWebhookPayload({ id: trackId, status: 'Seller Cancelled', ctime: ts, desc: 'Cancelled in Ekart' });
    expect(res1.processed).toBe(true);
    const resDup = await processEkartWebhookPayload({ id: trackId, status: 'Seller Cancelled', ctime: ts, desc: 'Cancelled in Ekart' });
    expect(resDup.processed).toBe(true);

    const after = await prisma.order.findUnique({ where: { id: order.id }, include: { shipment: { include: { events: true } } } });
    expect(after?.shipment?.status).toBe('CANCELLED');
    expect(after?.shipment?.cancelledAt).toBeTruthy();
    expect(after?.status).toBe('PACKED'); // Order remains separate from shipment cancellation
    expect(after?.shipment?.events.length).toBe(1); // Duplicate deduplicated
  });

  it('2. Authorized order cancellation initiates idempotent Razorpay refund (pending -> webhook completed) and blocks duplicate refunds', async () => {
    env.RAZORPAY_MODE = 'test';
    env.RAZORPAY_KEY_ID = 'rzp_test_mock';
    env.RAZORPAY_KEY_SECRET = 'secret_mock_123';
    env.RAZORPAY_WEBHOOK_SECRET = 'wh_secret_mock_123';

    const order = await prisma.order.create({
      data: {
        orderNumber: `SNC-CXL2-${ts}`,
        customer: { connect: { id: custId } },
        status: 'PACKED',
        paymentMethod: 'UPI',
        paymentStatus: 'CAPTURED',
        subtotalAmount: 500,
        shippingCharge: 0,
        taxAmount: 0,
        totalAmount: 500,
        customerNameSnapshot: 'CXL Ref Tester',
        customerEmailSnapshot: email,
        customerPhoneSnapshot: phone,
        shippingAddressSnapshot: { recipientName: 'CXL Ref Tester', phone, addressLine1: '101 St', city: 'Nagpur', state: 'MH', pincode: '440017' },
        payments: {
          create: { provider: 'razorpay', gatewayOrderId: `order_c2_${ts}`, transactionId: `pay_c2_${ts}`, amount: 500, status: 'CAPTURED' },
        },
      },
    });
    createdOrderIds.push(order.id);

    let rzpRefundCalls = 0;
    const mockRefundId = `rfnd_mock_${ts}`;
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes('/refund')) {
        rzpRefundCalls++;
        return new Response(
          JSON.stringify({ id: mockRefundId, payment_id: `pay_c2_${ts}`, amount: 50000, currency: 'INR', status: 'pending' }),
          { status: 200 }
        );
      }
      throw new Error('Unexpected fetch: ' + url);
    }) as any;

    const first = await cancelOrderAndInitiateRefund({ orderId: order.id, actorId: 'Admin', reason: 'Test cancel' });
    expect(first.order?.status).toBe('CANCELLED');
    expect(first.refund?.status).toBe('PROCESSING'); // Not marked COMPLETED prematurely!
    expect(first.refund?.razorpayRefundId).toBe(mockRefundId);

    // Duplicate refund attempt returns existing refund without calling Razorpay API again
    const dup = await initiateOrderRefund({ orderId: order.id, actorId: 'Admin' });
    expect(dup.id).toBe(first.refund?.id);
    expect(rzpRefundCalls).toBe(1);

    // Delayed refund.processed webhook marks Refund=COMPLETED and Order=REFUNDED
    const whBody = JSON.stringify({
      event: 'refund.processed',
      payload: { refund: { entity: { id: mockRefundId, payment_id: `pay_c2_${ts}`, amount: 50000, currency: 'INR', status: 'processed' } } },
    });
    const whSig = crypto.createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET).update(whBody).digest('hex');
    const whRes = await request(app)
      .post('/api/v1/payments/webhook')
      .set('x-razorpay-signature', whSig)
      .set('x-razorpay-event-id', `evt_rfnd_${ts}`)
      .set('Content-Type', 'application/json')
      .send(whBody);
    expect(whRes.status).toBe(200);

    const finalOrder = await prisma.order.findUnique({ where: { id: order.id }, include: { refunds: true } });
    expect(finalOrder?.status).toBe('REFUNDED');
    expect(finalOrder?.paymentStatus).toBe('REFUNDED');
    expect(finalOrder?.refunds[0]?.status).toBe('COMPLETED');
  });

  it('3. COD order cancellation and uncaptured online order do NOT initiate Razorpay refund', async () => {
    const codOrder = await prisma.order.create({
      data: {
        orderNumber: `SNC-CXLCOD-${ts}`,
        customer: { connect: { id: custId } },
        status: 'CONFIRMED',
        paymentMethod: 'COD',
        paymentStatus: 'PENDING',
        subtotalAmount: 399,
        shippingCharge: 0,
        taxAmount: 0,
        totalAmount: 399,
        customerNameSnapshot: 'CXL Ref Tester',
        customerEmailSnapshot: email,
        customerPhoneSnapshot: phone,
        shippingAddressSnapshot: { recipientName: 'CXL Ref Tester', phone, addressLine1: '101 St', city: 'Nagpur', state: 'MH', pincode: '440017' },
      },
    });
    createdOrderIds.push(codOrder.id);

    const codRes = await cancelOrderAndInitiateRefund({ orderId: codOrder.id, actorId: 'Admin', reason: 'COD test cancel' });
    expect(codRes.order?.status).toBe('CANCELLED');
    expect(codRes.refund).toBeNull();

    const pendingOrder = await prisma.order.create({
      data: {
        orderNumber: `SNC-CXLPEND-${ts}`,
        customer: { connect: { id: custId } },
        status: 'PENDING',
        paymentMethod: 'UPI',
        paymentStatus: 'PENDING',
        subtotalAmount: 399,
        shippingCharge: 0,
        taxAmount: 0,
        totalAmount: 399,
        customerNameSnapshot: 'CXL Ref Tester',
        customerEmailSnapshot: email,
        customerPhoneSnapshot: phone,
        shippingAddressSnapshot: { recipientName: 'CXL Ref Tester', phone, addressLine1: '101 St', city: 'Nagpur', state: 'MH', pincode: '440017' },
      },
    });
    createdOrderIds.push(pendingOrder.id);

    await expect(initiateOrderRefund({ orderId: pendingOrder.id, actorId: 'Admin' })).rejects.toThrow(/No captured Razorpay payment/i);
  });
});
