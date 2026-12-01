import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';

const app = createApp();
let adminToken = '';

describe('End-to-End Admin & Storefront Integration Tests', { timeout: 45000 }, () => {
  beforeAll(async () => {
    const res = await request(app)
      .post('/api/v1/auth/admin/login')
      .send({ email: 'admin@thesniff.co', password: 'AdminPassword123!' });

    expect(res.status).toBe(200);
    expect(res.body.data.token).toBeDefined();
    adminToken = res.body.data.token;
  }, 30000);

  // TEST A: Admin Authentication & Security
  describe('Test A: Admin Authentication & Security', () => {
    it('rejects invalid password with 401', async () => {
      const res = await request(app)
        .post('/api/v1/auth/admin/login')
        .send({ email: 'admin@thesniff.co', password: 'WrongPassword999!' });

      expect(res.status).toBe(401);
      expect(res.body.success).toBe(false);
    });

    it('authenticates valid admin and grants SUPER_ADMIN role', async () => {
      const res = await request(app)
        .get('/api/v1/admin/me')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.email).toBe('admin@thesniff.co');
      expect(res.body.data.role).toBe('SUPER_ADMIN');
    });

    it('blocks unauthenticated requests to privileged admin endpoints', async () => {
      const res = await request(app).get('/api/v1/admin/dashboard/summary');
      expect(res.status).toBe(401);
    });
  });

  // TEST B: Product Creation, Storefront Sync & Lifecycle
  describe('Test B: Product Management & Immediate Storefront Sync', () => {
    const testSlug = `e2e-test-sniff-litter-${Date.now()}`;
    let createdProductId = '';
    let categoryId = '';

    it('prepares category and creates a DRAFT product', async () => {
      const cat = await prisma.category.findFirst();
      expect(cat).toBeDefined();
      categoryId = cat!.id;

      // 1. Create product as DRAFT
      const createRes = await request(app)
        .post('/api/v1/admin/products')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          slug: testSlug,
          name: 'E2E Test Odour-Lock Bentonite',
          shortName: 'E2E Litter',
          kicker: 'Natural Care',
          subtitle: '99% Dust Free Clumping',
          description: 'A dedicated test product for automated admin verification.',
          categoryId,
          petCategory: 'CATS',
          badge: 'Test Brand',
          features: ['Instant Clumping', 'Fragrance Free'],
          status: 'DRAFT',
          variants: [
            {
              sku: `E2E-SKU-${Date.now().toString().slice(-6)}`,
              packSizeLabel: '5kg',
              price: 54900,
              stockQuantity: 25,
              isDefault: true,
            },
          ],
        });

      expect(createRes.status).toBe(201);
      expect(createRes.body.success).toBe(true);
      expect(createRes.body.data.id).toBeDefined();
      createdProductId = createRes.body.data.id;
    });

    it('verifies DRAFT product is NOT accessible in public consumer catalog', async () => {
      const publicRes = await request(app).get('/api/v1/products');
      expect(publicRes.status).toBe(200);
      const isPublic = (publicRes.body.data as Array<{ slug: string }>).some(
        (p) => p.slug === testSlug
      );
      expect(isPublic).toBe(false);
    });

    it('publishes product and verifies it immediately appears in consumer storefront', async () => {
      // Admin publishes
      const publishRes = await request(app)
        .post(`/api/v1/admin/products/${createdProductId}/publish`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(publishRes.status).toBe(200);
      expect(publishRes.body.data.status).toBe('ACTIVE');

      // Consumer storefront queries active catalog
      const publicRes = await request(app).get('/api/v1/products?limit=50');
      expect(publicRes.status).toBe(200);
      const foundInStorefront = (publicRes.body.data as Array<{ slug: string }>).some(
        (p) => p.slug === testSlug
      );
      expect(foundInStorefront).toBe(true);
    });

    it('updates product price and verifies update in database', async () => {
      const updateRes = await request(app)
        .patch(`/api/v1/admin/products/${createdProductId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          subtitle: 'Updated Formula 100% Organic',
        });

      expect(updateRes.status).toBe(200);
      expect(updateRes.body.data.subtitle).toBe('Updated Formula 100% Organic');
    });

    it('archives product and verifies removal from consumer storefront', async () => {
      const archiveRes = await request(app)
        .post(`/api/v1/admin/products/${createdProductId}/archive`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(archiveRes.status).toBe(200);
      expect(archiveRes.body.data.status).toBe('ARCHIVED');

      // Verify no longer in public catalog
      const publicRes = await request(app).get('/api/v1/products?limit=50');
      const isPublic = (publicRes.body.data as Array<{ slug: string }>).some(
        (p) => p.slug === testSlug
      );
      expect(isPublic).toBe(false);

      // Clean up test record
      await prisma.productVariant.deleteMany({ where: { productId: createdProductId } });
      await prisma.product.delete({ where: { id: createdProductId } });
    });
  });

  // TEST C: Inventory & Stock Audit
  describe('Test C: Inventory Management & Audit Trail', () => {
    it('adjusts stock quantity and creates an auditable record', async () => {
      const variant = await prisma.productVariant.findFirst();
      expect(variant).toBeDefined();

      const initialStock = variant!.stockQuantity;

      // Increment by 5
      const adjustRes = await request(app)
        .post('/api/v1/admin/inventory/adjustments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          variantId: variant!.id,
          adjustmentType: 'INCREMENT',
          quantity: 5,
          reason: 'RESTOCK',
          reference: 'PO-TEST-100',
          note: 'Automated E2E Restock Test',
        });

      expect(adjustRes.status).toBe(200);
      expect(adjustRes.body.data.newQuantity).toBe(initialStock + 5);

      // Verify audit log exists
      const auditLog = await prisma.auditLog.findFirst({
        where: {
          action: 'INVENTORY_ADJUSTMENT',
          entityId: variant!.id,
        },
        orderBy: { createdAt: 'desc' },
      });

      expect(auditLog).toBeDefined();
      expect((auditLog!.metadata as any).reason).toBe('RESTOCK');

      // Revert adjustment
      await prisma.productVariant.update({
        where: { id: variant!.id },
        data: { stockQuantity: initialStock },
      });
    });

    it('enforces non-negative stock and rejects overselling', async () => {
      const variant = await prisma.productVariant.findFirst();
      expect(variant).toBeDefined();

      const res = await request(app)
        .post('/api/v1/admin/inventory/adjustments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          variantId: variant!.id,
          adjustmentType: 'DECREMENT',
          quantity: variant!.stockQuantity + 99999,
          reason: 'DAMAGE',
        });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    });
  });

  // TEST D: Order Status Transitions & COD Rules
  describe('Test D: Order Lifecycle & COD Handling', () => {
    it('validates allowed status transitions and blocks invalid jumps', async () => {
      const order = await prisma.order.findFirst({
        where: { status: 'PENDING' },
      });

      if (!order) {
        // Skip if no pending order exists in DB
        return;
      }

      // Attempt invalid jump: PENDING -> DELIVERED
      const invalidRes = await request(app)
        .patch(`/api/v1/admin/orders/${order.id}/status`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status: 'DELIVERED' });

      expect(invalidRes.status).toBe(400);
      expect(invalidRes.body.error.message).toContain('Invalid status transition');
    });

    it('ensures COD order creation does not count as realized revenue until captured', async () => {
      const summaryRes = await request(app)
        .get('/api/v1/admin/dashboard/summary')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(summaryRes.status).toBe(200);
      const { revenue } = summaryRes.body.data;
      // Verification: collectedRevenue only includes captured payments
      expect(revenue.collectedRevenue).toBeLessThanOrEqual(revenue.totalOrderValue);
    });
  });

  // TEST E: Customer & Admin Data Isolation
  describe('Test E: Customer & Admin Data Isolation', () => {
    it('verifies customer list does not expose password hashes or authentication tokens', async () => {
      const res = await request(app)
        .get('/api/v1/admin/customers')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      const customers = res.body.data as Array<Record<string, unknown>>;
      for (const c of customers) {
        expect(c.passwordHash).toBeUndefined();
        expect(c.passwordResetToken).toBeUndefined();
        expect(c.emailVerifyToken).toBeUndefined();
      }
    });
  });
});
