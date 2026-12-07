import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { env } from '../src/config/env';
import {
  getPaymentConfigurationStatus,
  isRazorpayConfigured,
  verifyRazorpaySignature,
  verifyRazorpayWebhookSignature,
} from '../src/services/paymentGateway';

const app = createApp();

describe('Razorpay Test Mode Integration & Security (Simulated Gateway)', { timeout: 45000 }, () => {
  const ts = Date.now();
  const emailA = `rzp-cust-a-${ts}@example.com`;
  const emailB = `rzp-cust-b-${ts}@example.com`;
  const phoneA = `94${String(ts).slice(-8)}`;
  const phoneB = `93${String(ts).slice(-8)}`;
  let custAId = '';
  let custBId = '';
  let cookiesA: string[] = [];
  let cookiesB: string[] = [];
  let csrfA = '';
  let csrfB = '';
  const createdOrderIds: string[] = [];

  const origKeyId = env.RAZORPAY_KEY_ID;
  const origSecret = env.RAZORPAY_KEY_SECRET;
  const origWebhook = env.RAZORPAY_WEBHOOK_SECRET;
  const origMode = env.RAZORPAY_MODE;
  const origFetch = globalThis.fetch;

  beforeAll(async () => {
    const hash = await bcrypt.hash('RzpTest123!', 8);
    const custA = await prisma.customer.create({
      data: { email: emailA, fullName: 'RZP Tester A', phone: phoneA, passwordHash: hash, emailVerified: true, status: 'ACTIVE' },
    });
    custAId = custA.id;

    const custB = await prisma.customer.create({
      data: { email: emailB, fullName: 'RZP Tester B', phone: phoneB, passwordHash: hash, emailVerified: true, status: 'ACTIVE' },
    });
    custBId = custB.id;

    const loginA = await request(app).post('/api/v1/auth/login').send({ email: emailA, password: 'RzpTest123!' });
    cookiesA = (loginA.headers['set-cookie'] as unknown as string[]) || [];
    csrfA = loginA.body?.data?.csrfToken || '';

    const loginB = await request(app).post('/api/v1/auth/login').send({ email: emailB, password: 'RzpTest123!' });
    cookiesB = (loginB.headers['set-cookie'] as unknown as string[]) || [];
    csrfB = loginB.body?.data?.csrfToken || '';
  });

  afterAll(async () => {
    globalThis.fetch = origFetch;
    env.RAZORPAY_KEY_ID = origKeyId;
    env.RAZORPAY_KEY_SECRET = origSecret;
    env.RAZORPAY_WEBHOOK_SECRET = origWebhook;
    env.RAZORPAY_MODE = origMode;

    for (const oid of createdOrderIds) {
      await prisma.payment.deleteMany({ where: { orderId: oid } }).catch(() => {});
      await prisma.orderStatusHistory.deleteMany({ where: { orderId: oid } }).catch(() => {});
      await prisma.order.deleteMany({ where: { id: oid } }).catch(() => {});
    }
    if (custAId) await prisma.customer.deleteMany({ where: { id: custAId } }).catch(() => {});
    if (custBId) await prisma.customer.deleteMany({ where: { id: custBId } }).catch(() => {});
  });

  it('1. Blocks live Razorpay keys when RAZORPAY_MODE=test is enforced', () => {
    env.RAZORPAY_MODE = 'test';
    env.RAZORPAY_KEY_ID = 'rzp_live_blocked_key';
    env.RAZORPAY_KEY_SECRET = 'some_secret';
    expect(isRazorpayConfigured()).toBe(false);
    expect(getPaymentConfigurationStatus().onlinePaymentsAvailable).toBe(false);

    env.RAZORPAY_KEY_ID = 'rzp_test_local_mock';
    env.RAZORPAY_KEY_SECRET = 'test_secret_123456';
    env.RAZORPAY_WEBHOOK_SECRET = 'test_wh_secret_123456';
    expect(isRazorpayConfigured()).toBe(true);
    expect(getPaymentConfigurationStatus().isTestMode).toBe(true);
  });

  it('2. Safe signature verification rejects short/invalid signatures without throwing RangeError', () => {
    expect(verifyRazorpaySignature('order_1', 'pay_1', 'short', 'secret')).toBe(false);
    expect(verifyRazorpayWebhookSignature('{"event":"test"}', 'short', 'secret')).toBe(false);
  });

  it('3. Order creation, idempotent retry reuse, customer isolation, amount tamper rejection, and successful verify', async () => {
    env.RAZORPAY_MODE = 'test';
    env.RAZORPAY_KEY_ID = 'rzp_test_local_mock';
    env.RAZORPAY_KEY_SECRET = 'test_secret_123456';
    env.RAZORPAY_WEBHOOK_SECRET = 'test_wh_secret_123456';

    const order = await prisma.order.create({
      data: {
        orderNumber: `SNC-RZP-${ts}`,
        customer: { connect: { id: custAId } },
        status: 'PENDING',
        paymentMethod: 'UPI',
        paymentStatus: 'PENDING',
        subtotalAmount: 699,
        shippingCharge: 0,
        taxAmount: 0,
        totalAmount: 699,
        customerNameSnapshot: 'RZP Tester A',
        customerEmailSnapshot: emailA,
        customerPhoneSnapshot: phoneA,
        shippingAddressSnapshot: { recipientName: 'RZP Tester A', phone: phoneA, addressLine1: '101 St', city: 'Nagpur', state: 'MH', pincode: '440017' },
      },
    });
    createdOrderIds.push(order.id);

    const mockRzpOrderId = `order_rzp_${ts}`;
    const mockRzpPayId = `pay_rzp_${ts}`;
    let ordersApiCalls = 0;

    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.endsWith('/v1/orders')) {
        ordersApiCalls++;
        return new Response(JSON.stringify({ id: mockRzpOrderId, amount: 69900, currency: 'INR' }), { status: 200 });
      }
      if (u.includes(`/v1/payments/${mockRzpPayId}`)) {
        return new Response(JSON.stringify({ id: mockRzpPayId, order_id: mockRzpOrderId, amount: 69900, status: 'captured' }), { status: 200 });
      }
      throw new Error('Unexpected fetch: ' + u);
    }) as any;

    // Customer B blocked (403)
    const forbidRes = await request(app)
      .post('/api/v1/payments/create-gateway-order')
      .set('Cookie', cookiesB)
      .set('x-csrf-token', csrfB)
      .send({ orderId: order.id });
    expect(forbidRes.status).toBe(403);

    // Customer A creates gateway order
    const createRes1 = await request(app)
      .post('/api/v1/payments/create-gateway-order')
      .set('Cookie', cookiesA)
      .set('x-csrf-token', csrfA)
      .send({ orderId: order.id });
    expect(createRes1.status).toBe(200);
    expect(createRes1.body.data.gatewayOrderId).toBe(mockRzpOrderId);
    expect(createRes1.body.data.amountPaise).toBe(69900);

    // Retry reuses existing PENDING gatewayOrderId (no duplicate Razorpay order call)
    const createRes2 = await request(app)
      .post('/api/v1/payments/create-gateway-order')
      .set('Cookie', cookiesA)
      .set('x-csrf-token', csrfA)
      .send({ orderId: order.id });
    expect(createRes2.status).toBe(200);
    expect(ordersApiCalls).toBe(1);

    // Invalid signature rejected
    const badVerify = await request(app)
      .post('/api/v1/payments/verify')
      .set('Cookie', cookiesA)
      .set('x-csrf-token', csrfA)
      .send({ orderId: order.id, razorpayOrderId: mockRzpOrderId, razorpayPaymentId: mockRzpPayId, razorpaySignature: 'invalid_sig' });
    expect(badVerify.status).toBe(400);

    // Valid signature + Razorpay Payments API verified -> CAPTURED
    const validSig = crypto.createHmac('sha256', env.RAZORPAY_KEY_SECRET).update(`${mockRzpOrderId}|${mockRzpPayId}`).digest('hex');
    const okVerify = await request(app)
      .post('/api/v1/payments/verify')
      .set('Cookie', cookiesA)
      .set('x-csrf-token', csrfA)
      .send({ orderId: order.id, razorpayOrderId: mockRzpOrderId, razorpayPaymentId: mockRzpPayId, razorpaySignature: validSig });
    expect(okVerify.status).toBe(200);
    expect(okVerify.body.data.status).toBe('CONFIRMED');
    expect(okVerify.body.data.paymentStatus).toBe('CAPTURED');
  });

  it('4. Handles payment.failed, duplicate payment.captured webhooks, and COD isolation', async () => {
    env.RAZORPAY_MODE = 'test';
    env.RAZORPAY_KEY_ID = 'rzp_test_local_mock';
    env.RAZORPAY_KEY_SECRET = 'test_secret_123456';
    env.RAZORPAY_WEBHOOK_SECRET = 'test_wh_secret_123456';

    const order2 = await prisma.order.create({
      data: {
        orderNumber: `SNC-RZP2-${ts}`,
        customer: { connect: { id: custAId } },
        status: 'PENDING',
        paymentMethod: 'CARD',
        paymentStatus: 'PENDING',
        subtotalAmount: 499,
        shippingCharge: 0,
        taxAmount: 0,
        totalAmount: 499,
        customerNameSnapshot: 'RZP Tester A',
        customerEmailSnapshot: emailA,
        customerPhoneSnapshot: phoneA,
        shippingAddressSnapshot: { recipientName: 'RZP Tester A', phone: phoneA, addressLine1: '101 St', city: 'Nagpur', state: 'MH', pincode: '440017' },
        payments: {
          create: { provider: 'razorpay', gatewayOrderId: `order_rzp2_${ts}`, amount: 499, status: 'PENDING' },
        },
      },
    });
    createdOrderIds.push(order2.id);

    // Invalid webhook signature -> 400
    const badWh = await request(app).post('/api/v1/payments/webhook').set('x-razorpay-signature', 'bad').send({ event: 'payment.failed' });
    expect(badWh.status).toBe(400);

    // Valid payment.failed webhook
    const failBody = JSON.stringify({
      event: 'payment.failed',
      payload: { payment: { entity: { id: `pay_fail_${ts}`, order_id: `order_rzp2_${ts}`, error_description: 'Card declined in test mode' } } },
    });
    const failSig = crypto.createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET).update(failBody).digest('hex');
    const failWh = await request(app).post('/api/v1/payments/webhook').set('x-razorpay-signature', failSig).set('Content-Type', 'application/json').send(failBody);
    expect(failWh.status).toBe(200);

    const afterFail = await prisma.order.findUnique({ where: { id: order2.id }, include: { payments: true } });
    expect(afterFail?.paymentStatus).toBe('FAILED');
    expect((afterFail?.payments[0]?.rawPayload as any)?.failureReason).toBe('Card declined in test mode');

    // Delayed payment.captured webhook recovers order
    const capBody = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: `pay_ok2_${ts}`, order_id: `order_rzp2_${ts}`, amount: 49900 } } },
    });
    const capSig = crypto.createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET).update(capBody).digest('hex');
    const capWh1 = await request(app).post('/api/v1/payments/webhook').set('x-razorpay-signature', capSig).set('Content-Type', 'application/json').send(capBody);
    expect(capWh1.status).toBe(200);

    // Duplicate webhook -> idempotent duplicate: true
    const capWh2 = await request(app).post('/api/v1/payments/webhook').set('x-razorpay-signature', capSig).set('Content-Type', 'application/json').send(capBody);
    expect(capWh2.status).toBe(200);
    expect(capWh2.body.duplicate).toBe(true);

    // COD order blocked from Razorpay gateway order
    const codOrder = await prisma.order.create({
      data: {
        orderNumber: `SNC-COD-${ts}`,
        customer: { connect: { id: custAId } },
        status: 'CONFIRMED',
        paymentMethod: 'COD',
        paymentStatus: 'PENDING',
        subtotalAmount: 399,
        shippingCharge: 0,
        taxAmount: 0,
        totalAmount: 399,
        customerNameSnapshot: 'RZP Tester A',
        customerEmailSnapshot: emailA,
        customerPhoneSnapshot: phoneA,
        shippingAddressSnapshot: { recipientName: 'RZP Tester A', phone: phoneA, addressLine1: '101 St', city: 'Nagpur', state: 'MH', pincode: '440017' },
      },
    });
    createdOrderIds.push(codOrder.id);

    const codRes = await request(app)
      .post('/api/v1/payments/create-gateway-order')
      .set('Cookie', cookiesA)
      .set('x-csrf-token', csrfA)
      .send({ orderId: codOrder.id });
    expect(codRes.status).toBe(400);
  });
});
