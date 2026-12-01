import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { signAccessToken } from '../src/utils/jwt';
import bcrypt from 'bcryptjs';

const app = createApp();

describe('Admin Product Creation & Authentication Flow Verification', { timeout: 35000 }, () => {
  let adminToken = '';
  let adminRefreshToken = '';
  let adminId = '';
  let customerToken = '';
  let sampleCategoryId = '';
  let createdProductId = '';
  let createdProductSlug = '';

  beforeAll(async () => {
    // 1. Ensure Super Admin account
    let admin = await prisma.adminUser.findFirst({
      where: { email: 'admin@thesniff.co' },
    });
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
    adminId = admin.id;

    // 2. Ensure Customer account for negative authorization test
    const custEmail = `cust.auth.test.${Date.now()}@thesniff.co`;
    const custHash = await bcrypt.hash('CustomerPass123!', 8);
    const customer = await prisma.customer.create({
      data: {
        email: custEmail,
        fullName: 'Test Customer',
        passwordHash: custHash,
        status: 'ACTIVE',
      },
    });
    customerToken = signAccessToken({ sub: customer.id, type: 'customer' });

    // 3. Ensure Category
    let category = await prisma.category.findFirst({ where: { isActive: true } });
    if (!category) {
      category = await prisma.category.create({
        data: {
          name: 'Care Products',
          slug: `care-${Date.now()}`,
          sortOrder: 1,
          isActive: true,
        },
      });
    }
    sampleCategoryId = category.id;
  });

  // ==========================================
  // TEST A: ADMINISTRATOR SESSION & REFRESH
  // ==========================================
  it('Test A1: Admin login returns valid access token, refresh token, and profile', async () => {
    const res = await request(app)
      .post('/api/v1/auth/admin/login')
      .send({ email: 'admin@thesniff.co', password: 'AdminPassword123!' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.token).toBeDefined();
    expect(res.body.data.refreshToken).toBeDefined();
    expect(res.body.data.admin.role).toBe('SUPER_ADMIN');

    adminToken = res.body.data.token;
    adminRefreshToken = res.body.data.refreshToken;
  });

  it('Test A2: Authenticated administrator can query /api/v1/admin/me profile', async () => {
    const res = await request(app)
      .get('/api/v1/admin/me')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.email).toBe('admin@thesniff.co');
    expect(res.body.data.role).toBe('SUPER_ADMIN');
  });

  it('Test A3: Token refresh endpoint /auth/refresh returns new access token and rotated refresh token', async () => {
    const res = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: adminRefreshToken });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.token).toBeDefined();
    expect(res.body.data.refreshToken).toBeDefined();
    expect(res.body.data.token).not.toBe(adminToken);

    // Update tokens with the refreshed pair
    adminToken = res.body.data.token;
    adminRefreshToken = res.body.data.refreshToken;

    // Verify the new token works immediately
    const meRes = await request(app)
      .get('/api/v1/admin/me')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(meRes.status).toBe(200);
  });

  // ==========================================
  // TEST B: PRODUCT CREATION & PERSISTENCE
  // ==========================================
  it('Test B: Save and Synchronize creates product in PostgreSQL with variants and inventory', async () => {
    createdProductSlug = `sniff-premium-spray-${Date.now()}`;
    const productPayload = {
      name: 'The Sniff Co. Premium Pet Spray',
      slug: createdProductSlug,
      shortName: 'Premium Spray',
      kicker: '100% Organic & Vet Approved',
      subtitle: 'Natural grooming and odour neutralization',
      description: 'An organic formula carefully crafted for sensitive pet coats and skin.',
      categoryId: sampleCategoryId,
      petCategory: 'BOTH',
      badge: 'Bestseller',
      secondaryBadge: 'Eco Choice',
      features: ['All natural', 'pH balanced', 'Alcohol free'],
      status: 'ACTIVE',
      variants: [
        {
          sku: `SPRAY-${Date.now().toString().slice(-4)}-100`,
          packSizeLabel: '100ml',
          price: 499,
          salePrice: 449,
          stockQuantity: 50,
          isDefault: true,
        },
        {
          sku: `SPRAY-${Date.now().toString().slice(-4)}-250`,
          packSizeLabel: '250ml',
          price: 899,
          salePrice: null,
          stockQuantity: 30,
          isDefault: false,
        },
      ],
    };

    const res = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(productPayload);

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    const created = res.body.data;
    expect(created.id).toBeDefined();
    expect(created.slug).toBe(createdProductSlug);
    expect(created.status).toBe('ACTIVE');
    expect(created.variants.length).toBe(2);

    createdProductId = created.id;

    // Direct PostgreSQL validation
    const dbProduct = await prisma.product.findUnique({
      where: { id: createdProductId },
      include: { variants: true, category: true },
    });

    expect(dbProduct).toBeDefined();
    expect(dbProduct!.name).toBe('The Sniff Co. Premium Pet Spray');
    expect(dbProduct!.status).toBe('ACTIVE');
    expect(dbProduct!.variants.length).toBe(2);
    expect(dbProduct!.variants[0].price).toBe(499);
    expect(dbProduct!.variants[0].stockQuantity).toBe(50);
  });

  // ==========================================
  // TEST C: STOREFRONT SYNCHRONIZATION
  // ==========================================
  it('Test C: Newly created product is immediately accessible via consumer storefront API', async () => {
    const res = await request(app).get(`/api/v1/products/${createdProductSlug}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const product = res.body.data;
    expect(product.slug).toBe(createdProductSlug);
    expect(product.name).toBe('The Sniff Co. Premium Pet Spray');
    expect(product.status).toBe('ACTIVE');
    expect(product.variants.length).toBe(2);
    expect(product.variants[0].price).toBe(499);
  });

  // ==========================================
  // TEST D: AUTHORIZATION & NEGATIVE TESTS
  // ==========================================
  it('Test D1: Product creation without authentication is rejected with 401', async () => {
    const res = await request(app)
      .post('/api/v1/admin/products')
      .send({
        name: 'Unauthorized Product',
        slug: `unauth-${Date.now()}`,
        categoryId: sampleCategoryId,
        description: 'Should fail with 401',
        variants: [{ sku: 'TEST-1', packSizeLabel: '100g', price: 299, stockQuantity: 10, isDefault: true }],
      });

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it('Test D2: Product creation with invalid/fake token is rejected with 401', async () => {
    const res = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', 'Bearer invalid.fake.token')
      .send({
        name: 'Fake Token Product',
        slug: `fake-tok-${Date.now()}`,
        categoryId: sampleCategoryId,
        description: 'Should fail with 401',
        variants: [{ sku: 'TEST-2', packSizeLabel: '100g', price: 299, stockQuantity: 10, isDefault: true }],
      });

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it('Test D3: Product creation with ordinary customer token is rejected with 401 or 403', async () => {
    const res = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        name: 'Customer Created Product',
        slug: `cust-prod-${Date.now()}`,
        categoryId: sampleCategoryId,
        description: 'Should fail with 401/403',
        variants: [{ sku: 'TEST-3', packSizeLabel: '100g', price: 299, stockQuantity: 10, isDefault: true }],
      });

    // Customer token has type 'customer', not 'admin', so requireAdminAuth rejects with 401
    expect([401, 403]).toContain(res.status);
    expect(res.body.success).toBe(false);
  });

  // ==========================================
  // TEST E: EXISTING ADMIN ENDPOINTS REGRESSION CHECK
  // ==========================================
  it('Test E1: Admin product list endpoint works and includes the created product', async () => {
    const res = await request(app)
      .get('/api/v1/admin/products')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const items = res.body.data;
    const found = items.find((p: { id: string }) => p.id === createdProductId);
    expect(found).toBeDefined();
  });

  it('Test E2: Admin can unpublish and publish product with immediate status sync', async () => {
    // 1. Unpublish to DRAFT
    const unpubRes = await request(app)
      .post(`/api/v1/admin/products/${createdProductId}/unpublish`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(unpubRes.status).toBe(200);
    expect(unpubRes.body.data.status).toBe('DRAFT');

    // Storefront now returns 404 because product is DRAFT
    const storeDraftRes = await request(app).get(`/api/v1/products/${createdProductSlug}`);
    expect(storeDraftRes.status).toBe(404);

    // 2. Publish back to ACTIVE
    const pubRes = await request(app)
      .post(`/api/v1/admin/products/${createdProductId}/publish`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(pubRes.status).toBe(200);
    expect(pubRes.body.data.status).toBe('ACTIVE');

    // Storefront now returns 200 again
    const storeActiveRes = await request(app).get(`/api/v1/products/${createdProductSlug}`);
    expect(storeActiveRes.status).toBe(200);
  });
});
