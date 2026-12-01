import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { signAccessToken } from '../src/utils/jwt';
import bcrypt from 'bcryptjs';

const app = createApp();

describe('Financial Integrity, Dashboard Analytics & Auditable COD Collection', { timeout: 30000 }, () => {
  let adminId: string;
  let adminToken: string;
  let testCustomerId: string;
  let testCustomerToken: string;
  let sampleVariantId: string;
  let sampleVariantPrice: number;
  let createdOrderId: string;
  let createdOrderTotal: number;

  beforeAll(async () => {
    // 1. Ensure active Super Admin
    let admin = await prisma.adminUser.findFirst({ where: { status: 'ACTIVE' } });
    if (!admin) {
      const passwordHash = await bcrypt.hash('AdminPass123!', 8);
      admin = await prisma.adminUser.create({
        data: {
          email: `admin.fin.${Date.now()}@thesniff.co`,
          fullName: 'Financial Auditor Admin',
          role: 'SUPER_ADMIN',
          passwordHash,
          status: 'ACTIVE',
        },
      });
    }
    adminId = admin.id;
    adminToken = signAccessToken({ sub: admin.id, type: 'admin' });

    // 2. Ensure active Customer
    const custPass = await bcrypt.hash('CustPass123!', 8);
    const customer = await prisma.customer.create({
      data: {
        email: `fin.cust.${Date.now()}@thesniff.co`,
        fullName: 'Financial Test Customer',
        passwordHash: custPass,
        emailVerified: true,
      },
    });
    testCustomerId = customer.id;
    testCustomerToken = signAccessToken({ sub: customer.id, type: 'customer' });

    // 3. Find an active product variant
    const variant = await prisma.productVariant.findFirst({
      where: { isAvailable: true, stockQuantity: { gte: 10 } },
      include: { product: true },
    });
    expect(variant).toBeDefined();
    sampleVariantId = variant!.id;
    sampleVariantPrice = variant!.salePrice ?? variant!.price;
  });

  it('Phase 1 & 2: Authoritative Product & Order Pricing in Whole Rupees', async () => {
    // 1. Customer adds 2 items to cart
    await request(app)
      .post('/api/v1/cart/items')
      .set('Authorization', `Bearer ${testCustomerToken}`)
      .send({ variantId: sampleVariantId, quantity: 2 });

    // 2. Checkout quote
    const quoteRes = await request(app)
      .post('/api/v1/checkout/quote')
      .set('Authorization', `Bearer ${testCustomerToken}`)
      .send({
        shippingMethod: 'standard',
        pincode: '110001',
      });

    expect(quoteRes.status).toBe(200);
    const quote = quoteRes.body.data;
    const expectedSubtotal = sampleVariantPrice * 2;
    expect(quote.totals.subtotal).toBe(expectedSubtotal);
    // Integer rupees check
    expect(quote.totals.subtotal).toBeGreaterThanOrEqual(299);
    expect(quote.totals.totalAmount).toBe(expectedSubtotal + quote.totals.shippingCharge - quote.totals.couponDiscount);

    // 3. Create COD order
    const orderRes = await request(app)
      .post('/api/v1/checkout/create-order')
      .set('Authorization', `Bearer ${testCustomerToken}`)
      .send({
        paymentMethod: 'COD',
        shippingMethod: 'standard',
        shippingAddress: {
          recipientName: 'Financial Test Recipient',
          phone: '+919876543210',
          addressLine1: '42 Financial Park Road',
          addressLine2: 'Sector 5',
          city: 'New Delhi',
          state: 'Delhi',
          pincode: '110001',
        },
        contactEmail: 'fin.cust@thesniff.co',
        contactPhone: '+919876543210',
      });

    expect(orderRes.status).toBe(201);
    const order = orderRes.body.data;
    createdOrderId = order.id;
    createdOrderTotal = order.totalAmount;

    // Verify stored amounts are integers in rupees, NOT divided by 100 or multiplied by 100
    expect(order.totalAmount).toBe(expectedSubtotal + order.shippingCharge);
    expect(order.items[0].unitPrice).toBe(sampleVariantPrice);
    expect(order.items[0].lineTotal).toBe(sampleVariantPrice * 2);
    expect(order.items[0].quantity).toBe(2);
    expect(order.paymentStatus).toBe('PENDING');
  });

  it('Phase 5 & 7: Dashboard Summary returns authoritative revenue metrics in INR', async () => {
    const res = await request(app)
      .get('/api/v1/admin/dashboard/summary')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    const summary = res.body.data;

    // Verify revenue object structure
    expect(summary.revenue).toBeDefined();
    expect(typeof summary.revenue.totalOrderValue).toBe('number');
    expect(typeof summary.revenue.collectedRevenue).toBe('number');
    expect(typeof summary.revenue.pendingCodRevenue).toBe('number');
    expect(typeof summary.revenue.collectedCodRevenue).toBe('number');

    // Values must be whole rupees (at least ₹1,000 for store with multiple orders)
    expect(summary.revenue.totalOrderValue).toBeGreaterThanOrEqual(createdOrderTotal);
    expect(summary.revenue.pendingCodRevenue).toBeGreaterThanOrEqual(createdOrderTotal);

    // No fractional rupees or paise distortion
    expect(Number.isInteger(summary.revenue.totalOrderValue)).toBe(true);
    expect(Number.isInteger(summary.revenue.pendingCodRevenue)).toBe(true);
  });

  it('Phase 5 E: Supports reporting period filtering (today, 7d, 30d, this_month, all)', async () => {
    const [todayRes, allRes] = await Promise.all([
      request(app)
        .get('/api/v1/admin/dashboard/summary?period=today')
        .set('Authorization', `Bearer ${adminToken}`),
      request(app)
        .get('/api/v1/admin/dashboard/summary?period=all')
        .set('Authorization', `Bearer ${adminToken}`),
    ]);

    expect(todayRes.status).toBe(200);
    expect(allRes.status).toBe(200);

    expect(todayRes.body.data.period).toBe('today');
    expect(allRes.body.data.period).toBe('all');
    expect(allRes.body.data.orders.total).toBeGreaterThanOrEqual(todayRes.body.data.orders.total);
  });

  it('Phase 6: Recent Orders returns authoritative whole-rupee amounts matching order detail', async () => {
    const res = await request(app)
      .get('/api/v1/admin/dashboard/recent-orders')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    const recent = res.body.data;
    expect(Array.isArray(recent)).toBe(true);
    expect(recent.length).toBeGreaterThan(0);

    const match = recent.find((o: { id: string }) => o.id === createdOrderId);
    expect(match).toBeDefined();
    // Stored total matches recent order total exactly
    expect(match.totalAmount).toBe(createdOrderTotal);
    // Not ₹7 or ₹8: must be equal to real product total (e.g. ₹798, ₹1398, etc.)
    expect(match.totalAmount).toBeGreaterThanOrEqual(299);
  });

  it('Phase 8: Auditable COD Collection validates parameters and rejects over-collection', async () => {
    // 1. Rejects negative or zero amount
    const zeroRes = await request(app)
      .post(`/api/v1/admin/orders/${createdOrderId}/collect-cod`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amountCollected: 0 });
    expect(zeroRes.status).toBe(400);

    // 2. Rejects collection amount exceeding order total
    const excessRes = await request(app)
      .post(`/api/v1/admin/orders/${createdOrderId}/collect-cod`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amountCollected: createdOrderTotal + 500 });
    expect(excessRes.status).toBe(400);
    expect(excessRes.body.error.message).toContain('exceeds remaining outstanding balance');
  });

  it('Phase 8: Records verified COD collection, creates Payment record and updates order', async () => {
    const providerRef = `DEL-COD-${Date.now()}`;
    const res = await request(app)
      .post(`/api/v1/admin/orders/${createdOrderId}/collect-cod`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        amountCollected: createdOrderTotal,
        providerReference: providerRef,
        notes: 'Handed over by Delhivery courier representative',
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const updated = res.body.data;
    expect(updated.paymentStatus).toBe('CAPTURED');

    // Verify Payment record was created in PostgreSQL
    const payment = await prisma.payment.findFirst({
      where: { orderId: createdOrderId, status: 'CAPTURED' },
    });
    expect(payment).toBeDefined();
    expect(payment!.amount).toBe(createdOrderTotal);
    expect(payment!.provider).toBe('cash_on_delivery');
    expect(payment!.transactionId).toBe(providerRef);

    // Verify order audit history
    const historyEntry = await prisma.orderStatusHistory.findFirst({
      where: { orderId: createdOrderId, note: { contains: providerRef } },
    });
    expect(historyEntry).toBeDefined();

    // 3. Subsequent collection attempt is rejected because outstanding balance is now 0
    const secondRes = await request(app)
      .post(`/api/v1/admin/orders/${createdOrderId}/collect-cod`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amountCollected: 100 });
    expect(secondRes.status).toBe(400);
    expect(secondRes.body.error.message).toContain('already been fully collected');
  });
});
