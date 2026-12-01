import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import bcrypt from 'bcryptjs';

const app = createApp();

describe('Admin Product Validation and Creation Fix Verification', { timeout: 35000 }, () => {
  let adminToken = '';
  let sampleCategoryId = '';
  const createdProductIds: string[] = [];

  afterAll(async () => {
    if (createdProductIds.length > 0) {
      await prisma.productVariant.deleteMany({
        where: { productId: { in: createdProductIds } },
      });
      await prisma.productImage.deleteMany({
        where: { productId: { in: createdProductIds } },
      });
      await prisma.product.deleteMany({
        where: { id: { in: createdProductIds } },
      });
    }
  });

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

    // Login as admin
    const loginRes = await request(app)
      .post('/api/v1/auth/admin/login')
      .send({ email: 'admin@thesniff.co', password: 'AdminPassword123!' });
    expect(loginRes.status).toBe(200);
    adminToken = loginRes.body.data.token;

    // 2. Ensure Category
    let category = await prisma.category.findFirst({ where: { isActive: true } });
    if (!category) {
      category = await prisma.category.create({
        data: {
          name: 'Cat Hygiene',
          slug: `cat-hygiene-${Date.now()}`,
          sortOrder: 1,
          isActive: true,
        },
      });
    }
    sampleCategoryId = category.id;
  });

  // =========================================================================
  // TEST SUITE 1: OPTIONAL FIELDS NORMALIZATION (Subtitle, Badge, Slug, SKU)
  // =========================================================================

  it('1.1 Should successfully create product with empty string subtitle and null badge', async () => {
    const uniqueName = `Test Clumping Formula ${Date.now()}`;
    const res = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: uniqueName,
        subtitle: '', // empty optional subtitle must not fail min(2)
        badge: null,  // null optional badge
        secondaryBadge: '',
        description: 'Premium organic odor control clumping bentonite cat litter.',
        categoryId: sampleCategoryId,
        petCategory: 'CATS',
        variants: [
          {
            packSizeLabel: '5kg',
            price: 699,
            stockQuantity: 100,
            isDefault: true,
          },
        ],
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    if (res.body.data?.id) createdProductIds.push(res.body.data.id);
    expect(res.body.data.name).toBe(uniqueName);
    expect(res.body.data.subtitle).toBe('');
    expect(res.body.data.badge).toBeNull();
    expect(res.body.data.variants).toHaveLength(1);
    expect(res.body.data.variants[0].sku).toBeDefined(); // Auto-generated SKU
  });

  it('1.2 Should successfully create product with omitted subtitle and badge', async () => {
    const uniqueName = `Natural Herbal Shampoo ${Date.now()}`;
    const res = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: uniqueName,
        description: 'Gentle organic conditioning shampoo for dogs and cats.',
        categoryId: sampleCategoryId,
        petCategory: 'BOTH',
        variants: [
          {
            packSizeLabel: '250ml',
            price: 349,
            stockQuantity: 40,
            isDefault: true,
          },
        ],
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    if (res.body.data?.id) createdProductIds.push(res.body.data.id);
    expect(res.body.data.name).toBe(uniqueName);
    expect(res.body.data.subtitle).toBe('');
    expect(res.body.data.badge).toBeNull();
  });

  // =========================================================================
  // TEST SUITE 2: AUTOMATIC URL SLUG GENERATION & DUPLICATE RESOLUTION
  // =========================================================================

  it('2.1 Should automatically generate a clean URL slug from product name when slug is omitted or empty', async () => {
    const uniqueName = `Herbal Odour Neutralizer Spray ${Date.now()}`;
    const res = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: uniqueName,
        slug: '', // empty slug triggers auto-generation
        description: 'Plant-based enzyme odour neutralizer for home surfaces.',
        categoryId: sampleCategoryId,
        petCategory: 'CATS',
        variants: [
          {
            packSizeLabel: '500ml',
            price: 499,
            stockQuantity: 50,
            isDefault: true,
          },
        ],
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    if (res.body.data?.id) createdProductIds.push(res.body.data.id);
    expect(res.body.data.slug).toMatch(/^herbal-odour-neutralizer-spray/);
  });

  it('2.2 Should safely handle duplicate auto-generated slugs by appending an incremental counter', async () => {
    const baseName = `Duplicate Base Product ${Date.now()}`;

    // Create First
    const res1 = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: baseName,
        description: 'First version of duplicate test product.',
        categoryId: sampleCategoryId,
        variants: [
          {
            packSizeLabel: '100g',
            price: 199,
            stockQuantity: 10,
            isDefault: true,
          },
        ],
      });
    expect(res1.status).toBe(201);
    if (res1.body.data?.id) createdProductIds.push(res1.body.data.id);
    const slug1 = res1.body.data.slug;

    // Create Second with exact same name & empty slug
    const res2 = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: baseName,
        description: 'Second version of duplicate test product.',
        categoryId: sampleCategoryId,
        variants: [
          {
            packSizeLabel: '100g',
            price: 199,
            stockQuantity: 10,
            isDefault: true,
          },
        ],
      });
    expect(res2.status).toBe(201);
    if (res2.body.data?.id) createdProductIds.push(res2.body.data.id);
    const slug2 = res2.body.data.slug;

    expect(slug1).not.toBe(slug2);
    expect(slug2).toBe(`${slug1}-1`);
  });

  // =========================================================================
  // TEST SUITE 3: STOREFRONT AVAILABILITY & POSTGRESQL PERSISTENCE
  // =========================================================================

  it('3.1 Should verify created product is persisted in PostgreSQL and accessible via public storefront API', async () => {
    const uniqueName = `Storefront Live Test Item ${Date.now()}`;
    const createRes = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: uniqueName,
        subtitle: 'Storefront Direct Verification',
        description: 'Product created and immediately verifiable on public storefront endpoint.',
        categoryId: sampleCategoryId,
        petCategory: 'DOGS',
        badge: 'New Arrival',
        status: 'ACTIVE',
        variants: [
          {
            sku: `SNF-TEST-${Date.now().toString().slice(-4)}`,
            packSizeLabel: '1 Litre',
            price: 799,
            stockQuantity: 65,
            isDefault: true,
          },
        ],
      });

    expect(createRes.status).toBe(201);
    const created = createRes.body.data;
    if (created?.id) createdProductIds.push(created.id);

    // Verify in PostgreSQL directly
    const dbProduct = await prisma.product.findUnique({
      where: { id: created.id },
      include: { variants: true },
    });
    expect(dbProduct).toBeDefined();
    expect(dbProduct?.name).toBe(uniqueName);
    expect(dbProduct?.subtitle).toBe('Storefront Direct Verification');
    expect(dbProduct?.badge).toBe('New Arrival');

    // Query consumer storefront API (public GET /api/v1/products/:slug)
    const storeRes = await request(app).get(`/api/v1/products/${created.slug}`);
    expect(storeRes.status).toBe(200);
    expect(storeRes.body.success).toBe(true);
    expect(storeRes.body.data.name).toBe(uniqueName);
    expect(storeRes.body.data.badge).toBe('New Arrival');
    expect(storeRes.body.data.variants[0].price).toBe(799);
  });

  // =========================================================================
  // TEST SUITE 4: VALIDATION OF GENUINELY REQUIRED FIELDS (Must not be bypassed)
  // =========================================================================

  it('4.1 Should reject product creation with name < 2 characters with structured error', async () => {
    const res = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'A', // Only 1 char
        description: 'Valid description that has more than 10 characters.',
        categoryId: sampleCategoryId,
        variants: [{ packSizeLabel: '500ml', price: 499, stockQuantity: 10, isDefault: true }],
      });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.message).toContain('Product Name');
    expect(res.body.error.details).toBeDefined();
    expect(res.body.error.details.name).toBeDefined();
  });

  it('4.2 Should reject product creation with description < 10 characters with structured error', async () => {
    const res = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Valid Product Name',
        description: 'Short', // < 10 chars
        categoryId: sampleCategoryId,
        variants: [{ packSizeLabel: '500ml', price: 499, stockQuantity: 10, isDefault: true }],
      });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.message).toContain('Description');
    expect(res.body.error.details.description).toBeDefined();
  });

  it('4.3 Should reject product creation with missing category with structured error', async () => {
    const res = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Valid Product Name',
        description: 'Valid description with more than 10 characters.',
        categoryId: '',
        variants: [{ packSizeLabel: '500ml', price: 499, stockQuantity: 10, isDefault: true }],
      });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.message).toContain('Category');
    expect(res.body.error.details.categoryId).toBeDefined();
  });

  it('4.4 Should reject product creation with empty variants array', async () => {
    const res = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Valid Product Name',
        description: 'Valid description with more than 10 characters.',
        categoryId: sampleCategoryId,
        variants: [],
      });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.message).toContain('Product Variants');
    expect(res.body.error.details.variants).toBeDefined();
  });

  it('4.5 Should reject variant with zero or negative price', async () => {
    const res = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Valid Product Name',
        description: 'Valid description with more than 10 characters.',
        categoryId: sampleCategoryId,
        variants: [{ packSizeLabel: '500ml', price: 0, stockQuantity: 10, isDefault: true }],
      });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.message).toContain('Price');
  });

  it('4.6 Should reject variant with negative stock quantity', async () => {
    const res = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Valid Product Name',
        description: 'Valid description with more than 10 characters.',
        categoryId: sampleCategoryId,
        variants: [{ packSizeLabel: '500ml', price: 499, stockQuantity: -5, isDefault: true }],
      });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.message).toContain('Stock Quantity');
  });
});
