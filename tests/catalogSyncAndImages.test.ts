import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import path from 'path';
import fs from 'fs';
import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import bcrypt from 'bcryptjs';

const app = createApp();

describe('Product Catalog Synchronization, Cleanup & Image Fix Verification', { timeout: 35000 }, () => {
  let adminToken = '';
  let testCategoryId = '';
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

    // Login as admin
    const loginRes = await request(app)
      .post('/api/v1/auth/admin/login')
      .send({ email: 'admin@thesniff.co', password: 'AdminPassword123!' });
    expect(loginRes.status).toBe(200);
    adminToken = loginRes.body.data.token;

    // 2. Ensure Category
    const category = await prisma.category.findFirst({ where: { isActive: true } });
    expect(category).toBeDefined();
    testCategoryId = category!.id;
  });

  // =========================================================================
  // TEST SUITE 1: DUMMY & DIAGNOSTIC PRODUCTS CLEANUP
  // =========================================================================

  it('1.1 Should ensure public catalog returns only legitimate products (NO diagnostic or dummy products)', async () => {
    const res = await request(app).get('/api/v1/products');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const products = res.body.data;
    expect(Array.isArray(products)).toBe(true);

    // Verify none of the items are diagnostic or dummy products
    for (const p of products) {
      expect(p.name).not.toMatch(/Diagnostic Product/i);
      expect(p.name).not.toMatch(/Bearer Only/i);
      expect(p.name).not.toMatch(/Carrier Only/i);
      expect(p.slug).not.toMatch(/^diag-prod-/);
      expect(p.slug).not.toMatch(/^duplicate-base-product-/);
      expect(p.slug).not.toMatch(/^storefront-live-test-item-/);
    }
  });

  it('1.2 Should ensure active catalog products have R2 images and removed items (naruto, one-piece) are excluded', async () => {
    const res = await request(app).get('/api/v1/products/clumping-cat-litter');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.slug).toBe('clumping-cat-litter');
    expect(res.body.data.images.length).toBeGreaterThan(0);
    expect(res.body.data.images[0].url).toMatch(/^https?:\/\/|^\/uploads\//);

    const narutoRes = await request(app).get('/api/v1/products/naruto');
    expect(narutoRes.status).toBe(404);
    const onePieceRes = await request(app).get('/api/v1/products/one-piece');
    expect(onePieceRes.status).toBe(404);
  });

  // =========================================================================
  // TEST SUITE 2: DRAFT VS ACTIVE PUBLICATION VISIBILITY
  // =========================================================================

  it('2.1 Should create a product as DRAFT and verify it is hidden from public storefront API', async () => {
    const uniqueSlug = `draft-test-item-${Date.now()}`;
    const createRes = await request(app)
      .post('/api/v1/admin/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: `Draft Only Pet Gel ${Date.now()}`,
        slug: uniqueSlug,
        description: 'Soothing organic paw gel saved strictly as draft unlisted.',
        categoryId: testCategoryId,
        petCategory: 'CATS',
        status: 'DRAFT', // Saved as DRAFT
        variants: [
          {
            packSizeLabel: '100ml',
            price: 299,
            stockQuantity: 20,
            isDefault: true,
          },
        ],
      });

    expect(createRes.status).toBe(201);
    createdProductId = createRes.body.data.id;
    createdProductSlug = uniqueSlug;

    // Public API GET /products should NOT include it
    const listRes = await request(app).get('/api/v1/products');
    const inPublicList = listRes.body.data.some((p: any) => p.slug === uniqueSlug);
    expect(inPublicList).toBe(false);

    // Direct slug fetch GET /products/:slug should return 404
    const directRes = await request(app).get(`/api/v1/products/${uniqueSlug}`);
    expect(directRes.status).toBe(404);
  });

  it('2.2 Should publish the draft product and verify it immediately becomes visible in public catalog', async () => {
    const publishRes = await request(app)
      .post(`/api/v1/admin/products/${createdProductId}/publish`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(publishRes.status).toBe(200);
    expect(publishRes.body.data.status).toBe('ACTIVE');

    // Public API GET /products/:slug should now return 200 OK
    const directRes = await request(app).get(`/api/v1/products/${createdProductSlug}`);
    expect(directRes.status).toBe(200);
    expect(directRes.body.data.slug).toBe(createdProductSlug);

    // Public catalog listing should include it
    const listRes = await request(app).get('/api/v1/products');
    const inPublicList = listRes.body.data.some((p: any) => p.slug === createdProductSlug);
    expect(inPublicList).toBe(true);
  });

  // =========================================================================
  // TEST SUITE 3: PRODUCT IMAGE UPLOAD & STATIC SERVING
  // =========================================================================

  it('3.1 Should upload a product image, associate it with the product, and serve it via /uploads', async () => {
    // Create a temporary valid PNG buffer (1x1 pixel PNG)
    const pngBuffer = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    );

    const uploadRes = await request(app)
      .post(`/api/v1/admin/products/${createdProductId}/images`)
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('image', pngBuffer, 'test-product-image.png');

    expect(uploadRes.status).toBe(201);
    expect(uploadRes.body.success).toBe(true);
    expect(uploadRes.body.data.url).toMatch(/^https?:\/\/|^\/uploads\//);
    expect(uploadRes.body.data.isPrimary).toBe(true);

    const uploadedUrl: string = uploadRes.body.data.url;

    // Verify serving of the uploaded file (R2 public URL or local /uploads)
    if (uploadedUrl.startsWith('http')) {
      const r2Res = await fetch(uploadedUrl);
      expect(r2Res.status).toBe(200);
      expect(r2Res.headers.get('content-type')).toMatch(/image/);
    } else {
      const staticRes = await request(app).get(uploadedUrl);
      expect(staticRes.status).toBe(200);
      expect(staticRes.headers['content-type']).toMatch(/image/);
    }

    // Verify that GET /products/:slug includes the uploaded image
    const prodRes = await request(app).get(`/api/v1/products/${createdProductSlug}`);
    expect(prodRes.status).toBe(200);
    expect(prodRes.body.data.images.length).toBeGreaterThan(0);
    expect(prodRes.body.data.images[0].url).toBe(uploadedUrl);
  });

  // Cleanup the test product created in this suite
  afterAll(async () => {
    if (createdProductId) {
      await prisma.productImage.deleteMany({ where: { productId: createdProductId } });
      await prisma.productVariant.deleteMany({ where: { productId: createdProductId } });
      await prisma.product.deleteMany({ where: { id: createdProductId } });
    }
  });
});
