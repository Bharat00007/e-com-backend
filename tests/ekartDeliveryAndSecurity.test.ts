import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { env } from '../src/config/env';
import { isOriginAllowed } from '../src/utils/origins';
import { resetEkartTokenCache } from '../src/services/ekartService';

const app = createApp();

describe('Ekart Delivery Integration & Security Audit Verification', { timeout: 45000 }, () => {
  let adminToken = '';
  let customerACookies: string[] = [];
  let customerACsrf = '';
  let customerBCookies: string[] = [];
  let customerAId = '';
  let customerBId = '';
  let variantId = '';
  let prepaidOrderId = '';
  let prepaidOrderNumber = '';
  let codOrderId = '';
  let codOrderNumber = '';
  const createdOrderIds: string[] = [];

  const emailA = `ekart-cust-a-${Date.now()}@example.com`;
  const emailB = `ekart-cust-b-${Date.now()}@example.com`;
  const testPass = 'EkartTestPass123!';

  const originalEnv = {
    EKART_CLIENT_ID: env.EKART_CLIENT_ID,
    EKART_USERNAME: env.EKART_USERNAME,
    EKART_PASSWORD: env.EKART_PASSWORD,
    EKART_WEBHOOK_SECRET: env.EKART_WEBHOOK_SECRET,
  };

  beforeAll(async () => {
    // Configure sandbox/mock Ekart env vars for test execution
    env.EKART_CLIENT_ID = 'TEST_CLIENT_ID';
    env.EKART_USERNAME = 'test_user';
    env.EKART_PASSWORD = 'test_password';
    env.EKART_WEBHOOK_SECRET = 'test_webhook_secret_123';
    resetEkartTokenCache();

    // Ensure Super Admin
    let admin = await prisma.adminUser.findFirst({ where: { email: 'admin@thesniff.co' } });
    if (!admin) {
      const passwordHash = await bcrypt.hash('AdminPassword123!', 8);
      admin = await prisma.adminUser.create({
        data: {
          email: 'admin@thesniff.co',
          fullName: 'Super Admin',
          role: 'SUPER_ADMIN',
          passwordHash,
          status: 'ACTIVE',
        },
      });
    }

    const adminLogin = await request(app)
      .post('/api/v1/auth/admin/login')
      .send({ email: 'admin@thesniff.co', password: 'AdminPassword123!' });
    expect(adminLogin.status).toBe(200);
    adminToken = adminLogin.body.data.token;

    // Ensure DeliveryConfig has seller details
    await prisma.deliveryConfig.upsert({
      where: { id: 'ekart' },
      create: {
        id: 'ekart',
        provider: 'ekart',
        pickupAlias: 'Primary Warehouse',
        returnAlias: 'Primary Warehouse',
        sellerName: 'The Sniff Co.',
        sellerAddress: '123 Pet Care Lane, Bengaluru, KA 560001',
        sellerGstTin: '29ABCDE1234F1Z5',
      },
      update: {
        sellerAddress: '123 Pet Care Lane, Bengaluru, KA 560001',
        sellerGstTin: '29ABCDE1234F1Z5',
      },
    });

    // Create two customers (A owns orders, B tests IDOR protection)
    const passwordHash = await bcrypt.hash(testPass, 8);
    const [custA, custB, variant] = await Promise.all([
      prisma.customer.create({
        data: {
          email: emailA,
          fullName: 'Ekart Customer A',
          phone: '+919876500001',
          passwordHash,
          status: 'ACTIVE',
          emailVerified: true,
        },
      }),
      prisma.customer.create({
        data: {
          email: emailB,
          fullName: 'Ekart Customer B',
          phone: '+919876500002',
          passwordHash,
          status: 'ACTIVE',
          emailVerified: true,
        },
      }),
      prisma.productVariant.findFirst({ where: { isAvailable: true } }),
    ]);

    customerAId = custA.id;
    customerBId = custB.id;
    expect(variant).not.toBeNull();
    variantId = variant!.id;

    const loginA = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: emailA, password: testPass });
    expect(loginA.status).toBe(200);
    customerACsrf = loginA.body.data.csrfToken || '';
    customerACookies = Array.isArray(loginA.headers['set-cookie'])
      ? loginA.headers['set-cookie']
      : [loginA.headers['set-cookie']];

    const loginB = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: emailB, password: testPass });
    expect(loginB.status).toBe(200);
    customerBCookies = Array.isArray(loginB.headers['set-cookie'])
      ? loginB.headers['set-cookie']
      : [loginB.headers['set-cookie']];

    // Create 1 Prepaid Confirmed Order & 1 COD Confirmed Order for Customer A
    const ts = Date.now();
    const prepaidOrder = await prisma.order.create({
      data: {
        orderNumber: `SNF-TEST-PRE-${ts}`,
        customerId: customerAId,
        customerNameSnapshot: 'Ekart Customer A',
        customerEmailSnapshot: emailA,
        customerPhoneSnapshot: '9876500001',
        shippingAddressSnapshot: {
          recipientName: 'Ekart Customer A',
          phone: '9876500001',
          addressLine1: '45 Indiranagar 100ft Rd',
          city: 'Bengaluru',
          state: 'Karnataka',
          pincode: '560038',
        },
        status: 'CONFIRMED',
        paymentStatus: 'CAPTURED',
        paymentMethod: 'UPI',
        subtotalAmount: 499,
        taxAmount: 76,
        totalAmount: 499,
        items: {
          create: {
            variantId,
            productName: 'Dry Shampoo',
            packSizeLabel: '150ml',
            sku: `SKU-PRE-${ts}`,
            unitPrice: 499,
            quantity: 1,
            lineTotal: 499,
          },
        },
      },
    });
    prepaidOrderId = prepaidOrder.id;
    prepaidOrderNumber = prepaidOrder.orderNumber;
    createdOrderIds.push(prepaidOrderId);

    const codOrder = await prisma.order.create({
      data: {
        orderNumber: `SNF-TEST-COD-${ts}`,
        customerId: customerAId,
        customerNameSnapshot: 'Ekart Customer A',
        customerEmailSnapshot: emailA,
        customerPhoneSnapshot: '9876500001',
        shippingAddressSnapshot: {
          recipientName: 'Ekart Customer A',
          phone: '9876500001',
          addressLine1: '45 Indiranagar 100ft Rd',
          city: 'Bengaluru',
          state: 'Karnataka',
          pincode: '560038',
        },
        status: 'PACKED',
        paymentStatus: 'PENDING',
        paymentMethod: 'COD',
        subtotalAmount: 699,
        taxAmount: 107,
        totalAmount: 699,
        items: {
          create: {
            variantId,
            productName: 'Cat Litter',
            packSizeLabel: '5kg',
            sku: `SKU-COD-${ts}`,
            unitPrice: 699,
            quantity: 1,
            lineTotal: 699,
          },
        },
      },
    });
    codOrderId = codOrder.id;
    codOrderNumber = codOrder.orderNumber;
    createdOrderIds.push(codOrderId);
  }, 35000);

  afterAll(async () => {
    vi.restoreAllMocks();
    env.EKART_CLIENT_ID = originalEnv.EKART_CLIENT_ID;
    env.EKART_USERNAME = originalEnv.EKART_USERNAME;
    env.EKART_PASSWORD = originalEnv.EKART_PASSWORD;
    env.EKART_WEBHOOK_SECRET = originalEnv.EKART_WEBHOOK_SECRET;
    resetEkartTokenCache();

    if (createdOrderIds.length > 0) {
      await prisma.shipmentBookingAttempt.deleteMany({
        where: { orderId: { in: createdOrderIds } },
      });
      await prisma.order.deleteMany({
        where: { id: { in: createdOrderIds } },
      });
    }
    const custIds = [customerAId, customerBId].filter(Boolean);
    if (custIds.length > 0) {
      await prisma.customerSession.deleteMany({ where: { customerId: { in: custIds } } });
      await prisma.refreshToken.deleteMany({ where: { customerId: { in: custIds } } });
      await prisma.customer.deleteMany({ where: { id: { in: custIds } } });
    }
  }, 35000);

  it('enforces CORS origin allowlist, RBAC on admin delivery routes, and COD payment guard', async () => {
    expect(isOriginAllowed('https://attacker-evil.vercel.app')).toBe(false);
    expect(isOriginAllowed('https://thesniff.co')).toBe(true);

    // Unauthenticated & customer access to admin delivery routes must fail
    const unauth = await request(app).get('/api/v1/admin/delivery/overview');
    expect(unauth.status).toBe(401);

    const custAdmin = await request(app)
      .get('/api/v1/admin/delivery/overview')
      .set('Cookie', customerACookies);
    expect([401, 403]).toContain(custAdmin.status);

    // COD order cannot initiate Razorpay gateway order
    const codPayRes = await request(app)
      .post('/api/v1/payments/create-gateway-order')
      .set('Cookie', customerACookies)
      .set('x-csrf-token', customerACsrf)
      .send({ orderId: codOrderId });
    expect(codPayRes.status).toBe(400);
  });

  it('requires order to be PACKED before Ekart booking and handles failed booking retry', async () => {
    // Prepaid order is CONFIRMED (not PACKED yet) -> must be rejected
    const notPackedRes = await request(app)
      .post(`/api/v1/admin/delivery/orders/${prepaidOrderId}/book-ekart`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ serviceType: 'SURFACE' });
    expect(notPackedRes.status).toBe(400);

    // Simulate Ekart API failure on first attempt for COD order (which IS PACKED)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/integrations/v2/auth/token/')) {
        return new Response(
          JSON.stringify({ access_token: 'mock_ekart_token', expires_in: 86400, token_type: 'Bearer', scope: 'core:all' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/v1/package/create')) {
        return new Response(
          JSON.stringify({ status: false, message: 'Temporary Ekart upstream error' }),
          { status: 502, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const failedBookRes = await request(app)
      .post(`/api/v1/admin/delivery/orders/${codOrderId}/book-ekart`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ serviceType: 'SURFACE' });
    expect(failedBookRes.status).toBe(502);

    const failedShipment = await prisma.shipment.findUnique({ where: { orderId: codOrderId } });
    expect(failedShipment?.status).toBe('FAILED');
    expect(failedShipment?.lastError).toContain('Temporary Ekart upstream error');

    fetchSpy.mockRestore();
  });

  it('books Ekart shipment, prevents duplicates, schedules pickup, processes signed webhook idempotently, and enforces customer ownership', async () => {
    const trackingId = `EKART${Date.now()}`;
    const wbn = `WBN${Date.now()}`;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/integrations/v2/auth/token/')) {
        return new Response(
          JSON.stringify({ access_token: 'mock_ekart_token', expires_in: 86400, token_type: 'Bearer', scope: 'core:all' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/v1/package/create')) {
        return new Response(
          JSON.stringify({
            status: true,
            remark: 'Successfully created shipment',
            tracking_id: trackingId,
            vendor: 'EKART',
            barcodes: { wbn, order: codOrderNumber },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/data/shipment/dispatch-date')) {
        return new Response(
          JSON.stringify({ data: [{ status: true, remark: 'Updated', tracking_id: trackingId }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    // 1. Retry booking on the previously FAILED COD order -> succeeds
    const bookRes = await request(app)
      .post(`/api/v1/admin/delivery/orders/${codOrderId}/book-ekart`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ serviceType: 'EXPRESS', weightGrams: 1200 });
    expect(bookRes.status).toBe(200);
    expect(bookRes.body.data.ekartTrackingId).toBe(trackingId);
    expect(bookRes.body.data.awbNumber).toBe(wbn);
    expect(bookRes.body.data.paymentMode).toBe('COD');
    expect(bookRes.body.data.codAmount).toBe(699);

    // 2. Duplicate booking attempt must be blocked (409)
    const dupRes = await request(app)
      .post(`/api/v1/admin/delivery/orders/${codOrderId}/book-ekart`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ serviceType: 'EXPRESS' });
    expect(dupRes.status).toBe(409);

    // 3. Schedule pickup
    const pickupRes = await request(app)
      .post(`/api/v1/admin/delivery/orders/${codOrderId}/schedule-pickup`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ dispatchDate: '2026-12-10' });
    expect(pickupRes.status).toBe(200);
    expect(pickupRes.body.data.status).toBe('PICKUP_SCHEDULED');

    // 4. Webhook without valid signature must be rejected (401) on both endpoints
    const badWebhook = await request(app)
      .post('/api/webhooks/ekart')
      .set('x-ekart-signature', 'invalid_sig')
      .send({ id: trackingId, status: 'Delivered' });
    expect(badWebhook.status).toBe(401);

    // 5. Signed webhook updates tracking & order status idempotently
    const webhookPayload = JSON.stringify({
      id: trackingId,
      wbn,
      status: 'Delivered',
      desc: 'Delivered Successfully to recipient',
      location: 'Bengaluru Hub',
      ctime: 1796380000000,
    });
    const sig = crypto
      .createHmac('sha256', env.EKART_WEBHOOK_SECRET)
      .update(webhookPayload)
      .digest('hex');

    const okWebhook1 = await request(app)
      .post('/api/webhooks/ekart')
      .set('Content-Type', 'application/json')
      .set('x-ekart-signature', sig)
      .send(webhookPayload);
    expect(okWebhook1.status).toBe(200);

    // Send duplicate webhook to /api/v1/shipping/ekart/webhook -> idempotent, still 1 event
    const okWebhook2 = await request(app)
      .post('/api/v1/shipping/ekart/webhook')
      .set('Content-Type', 'application/json')
      .set('x-ekart-signature', sig)
      .send(webhookPayload);
    expect(okWebhook2.status).toBe(200);

    const eventsCount = await prisma.shipmentTrackingEvent.count({
      where: { shipment: { orderId: codOrderId } },
    });
    expect(eventsCount).toBe(1);

    // 6. Customer A sees genuine tracking; Customer B is blocked (403); Unauthenticated is blocked (401)
    const unauthTrack = await request(app).get(`/api/v1/shipping/track/${trackingId}`);
    expect(unauthTrack.status).toBe(401);

    const custBTrack = await request(app)
      .get(`/api/v1/shipping/track/${trackingId}`)
      .set('Cookie', customerBCookies);
    expect(custBTrack.status).toBe(403);

    const custATrack = await request(app)
      .get(`/api/v1/orders/${codOrderNumber}/tracking`)
      .set('Cookie', customerACookies);
    expect(custATrack.status).toBe(200);
    expect(custATrack.body.data.currentStatus).toBe('DELIVERED');
    expect(custATrack.body.data.paymentStatus).toBe('CAPTURED');
    expect(custATrack.body.data.shipment.ekartTrackingId).toBe(trackingId);
    expect(custATrack.body.data.shipment.events.length).toBe(1);

    fetchSpy.mockRestore();
  });
});
