import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';

const app = createApp();
let adminToken = '';

describe('Admin Dashboard Backend API', { timeout: 30000 }, () => {
  beforeAll(async () => {
    const res = await request(app)
      .post('/api/v1/auth/admin/login')
      .send({ email: 'admin@thesniff.co', password: 'AdminPassword123!' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.token).toBeDefined();
    adminToken = res.body.data.token;
  }, 30000);

  it('rejects unauthorized requests to admin endpoints with 401', async () => {
    const [summaryRes, prodRes, invRes, reportsRes] = await Promise.all([
      request(app).get('/api/v1/admin/dashboard/summary'),
      request(app).get('/api/v1/admin/products'),
      request(app).get('/api/v1/admin/inventory'),
      request(app).get('/api/v1/admin/reports/sales'),
    ]);

    expect(summaryRes.status).toBe(401);
    expect(prodRes.status).toBe(401);
    expect(invRes.status).toBe(401);
    expect(reportsRes.status).toBe(401);
  });

  it('GET /api/v1/admin/me returns admin profile and permissions', async () => {
    const res = await request(app)
      .get('/api/v1/admin/me')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.email).toBe('admin@thesniff.co');
    expect(res.body.data.role).toBe('SUPER_ADMIN');
  });

  it('GET /api/v1/admin/dashboard/summary returns accurate real KPI counts', async () => {
    const res = await request(app)
      .get('/api/v1/admin/dashboard/summary')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const { orders, products, customers, revenue } = res.body.data;

    expect(orders).toBeDefined();
    expect(typeof orders.total).toBe('number');
    expect(typeof orders.pending).toBe('number');
    expect(typeof orders.delivered).toBe('number');

    expect(products).toBeDefined();
    expect(products.total).toBeGreaterThan(0);
    expect(typeof products.active).toBe('number');
    expect(typeof products.lowStock).toBe('number');

    expect(customers).toBeDefined();
    expect(typeof customers.total).toBe('number');

    expect(revenue).toBeDefined();
    expect(typeof revenue.totalOrderValue).toBe('number');
    expect(typeof revenue.collectedRevenue).toBe('number');
    expect(typeof revenue.pendingCodRevenue).toBe('number');
  });

  it('GET /api/v1/admin/dashboard/analytics returns 30-day sales trend and top products', async () => {
    const res = await request(app)
      .get('/api/v1/admin/dashboard/analytics')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data.salesTrend)).toBe(true);
    expect(res.body.data.salesTrend.length).toBe(30);
    expect(Array.isArray(res.body.data.topProducts)).toBe(true);
    expect(Array.isArray(res.body.data.categories)).toBe(true);
  });

  it('GET /api/v1/admin/products returns paginated products with variants and categories', async () => {
    const res = await request(app)
      .get('/api/v1/admin/products?limit=10')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.meta).toBeDefined();
    expect(res.body.meta.total).toBeGreaterThan(0);

    const firstProduct = res.body.data[0];
    expect(firstProduct.name).toBeDefined();
    expect(firstProduct.category).toBeDefined();
    expect(Array.isArray(firstProduct.variants)).toBe(true);
  });

  it('GET /api/v1/admin/inventory returns variants with stock quantities', async () => {
    const res = await request(app)
      .get('/api/v1/admin/inventory')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data.length).toBeGreaterThan(0);

    const firstVariant = res.body.data[0];
    expect(firstVariant.sku).toBeDefined();
    expect(typeof firstVariant.stockQuantity).toBe('number');
    expect(firstVariant.product).toBeDefined();
  });

  it('POST /api/v1/admin/inventory/adjustments rejects negative stock', async () => {
    // Get a variant to test
    const invRes = await request(app)
      .get('/api/v1/admin/inventory')
      .set('Authorization', `Bearer ${adminToken}`);
    const variant = invRes.body.data[0];

    // Attempt to decrement by way more than on-hand stock
    const res = await request(app)
      .post('/api/v1/admin/inventory/adjustments')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        variantId: variant.id,
        adjustmentType: 'DECREMENT',
        quantity: 99999999,
        reason: 'DAMAGE',
      });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('GET /api/v1/admin/reports/sales returns aggregated report', async () => {
    const res = await request(app)
      .get('/api/v1/admin/reports/sales')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(typeof res.body.data.orderCount).toBe('number');
    expect(typeof res.body.data.totalNet).toBe('number');
  });

  it('GET /api/v1/admin/reports/export/orders streams CSV', async () => {
    const res = await request(app)
      .get('/api/v1/admin/reports/export/orders')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.text).toContain('Order Number');
  });

  it('GET /api/v1/admin/notifications returns low stock and pending order alerts', async () => {
    const res = await request(app)
      .get('/api/v1/admin/notifications')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
  });
});
