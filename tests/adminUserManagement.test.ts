import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';

const app = createApp();

describe('Admin User Management Workflow', { timeout: 35000 }, () => {
  let adminToken = '';
  let adminUserId = '';
  let testCustomerId = '';
  const testEmail = `test-user-mgmt-${Date.now()}@example.com`;
  const testPassword = 'TestUserPass123!';
  let customerCookies: string[] = [];

  beforeAll(async () => {
    // Ensure Super Admin exists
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
    adminUserId = admin.id;

    // Login as admin
    const adminLoginRes = await request(app)
      .post('/api/v1/auth/admin/login')
      .send({ email: 'admin@thesniff.co', password: 'AdminPassword123!' });
    expect(adminLoginRes.status).toBe(200);
    adminToken = adminLoginRes.body.data.token;

    // Create a dedicated test customer
    const passwordHash = await bcrypt.hash(testPassword, 8);
    const customer = await prisma.customer.create({
      data: {
        email: testEmail,
        fullName: 'Test User Management',
        phone: '+919876543210',
        passwordHash,
        status: 'ACTIVE',
        emailVerified: true,
      },
    });
    testCustomerId = customer.id;

    // Log in as the test customer to establish an active session
    const customerLoginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: testEmail, password: testPassword });
    expect(customerLoginRes.status).toBe(200);
    const rawCookies = customerLoginRes.headers['set-cookie'];
    customerCookies = Array.isArray(rawCookies)
      ? rawCookies
      : rawCookies
        ? [rawCookies]
        : [];
    expect(customerCookies.length).toBeGreaterThan(0);
  }, 35000);

  afterAll(async () => {
    if (testCustomerId) {
      await prisma.auditLog.deleteMany({
        where: { entityType: 'Customer', entityId: testCustomerId },
      });
      await prisma.customerSession.deleteMany({
        where: { customerId: testCustomerId },
      });
      await prisma.refreshToken.deleteMany({
        where: { customerId: testCustomerId },
      });
      await prisma.customer.deleteMany({
        where: { id: testCustomerId },
      });
    }
  }, 35000);

  it('rejects unauthenticated and customer-authenticated access to admin user management endpoints', async () => {
    const unauthList = await request(app).get('/api/v1/admin/customers');
    expect(unauthList.status).toBe(401);

    const unauthDetail = await request(app).get(`/api/v1/admin/customers/${testCustomerId}`);
    expect(unauthDetail.status).toBe(401);

    const unauthPatch = await request(app)
      .patch(`/api/v1/admin/customers/${testCustomerId}/status`)
      .send({ status: 'SUSPENDED' });
    expect(unauthPatch.status).toBe(401);

    // Customer cookie should not grant access to admin routes
    const custList = await request(app)
      .get('/api/v1/admin/customers')
      .set('Cookie', customerCookies);
    expect([401, 403]).toContain(custList.status);
  });

  it('lists registered users with search, filtering, sorting, pagination, and zero sensitive fields', async () => {
    const res = await request(app)
      .get('/api/v1/admin/customers')
      .query({
        search: testEmail,
        status: 'ACTIVE',
        sort: 'newest',
        page: 1,
        limit: 10,
      })
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data.length).toBe(1);
    expect(res.body.meta).toMatchObject({
      page: 1,
      limit: 10,
      total: 1,
    });

    const user = res.body.data[0];
    expect(user.id).toBe(testCustomerId);
    expect(user.email).toBe(testEmail);
    expect(user.fullName).toBe('Test User Management');
    expect(user.phone).toBe('+919876543210');
    expect(user.status).toBe('ACTIVE');
    expect(typeof user.orderCount).toBe('number');
    expect(typeof user.totalSpend).toBe('number');
    expect(user.passwordHash).toBeUndefined();
    expect(user.otp).toBeUndefined();
    expect(user.tokenHash).toBeUndefined();
    expect(user.csrfSecret).toBeUndefined();
  });

  it('fetches detailed user profile, order history, and sanitized session activity', async () => {
    const res = await request(app)
      .get(`/api/v1/admin/customers/${testCustomerId}`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const detail = res.body.data;
    expect(detail.id).toBe(testCustomerId);
    expect(detail.email).toBe(testEmail);
    expect(Array.isArray(detail.orders)).toBe(true);
    expect(Array.isArray(detail.addresses)).toBe(true);
    expect(Array.isArray(detail.sessions)).toBe(true);
    expect(detail.sessions.length).toBeGreaterThanOrEqual(1);
    expect(detail.activeSessionCount).toBeGreaterThanOrEqual(1);

    // Ensure no sensitive secrets are leaked
    expect(detail.passwordHash).toBeUndefined();
    for (const session of detail.sessions) {
      expect(session.tokenHash).toBeUndefined();
      expect(session.csrfSecret).toBeUndefined();
      expect(session.id).toBeDefined();
      expect(session.createdAt).toBeDefined();
    }
  });

  it('suspends a user, revokes active sessions, blocks customer login, and reactivates cleanly', async () => {
    // 1. Confirm customer session currently works
    const meBefore = await request(app)
      .get('/api/v1/customers/me')
      .set('Cookie', customerCookies);
    expect(meBefore.status).toBe(200);

    // 2. Suspend user via Admin API
    const suspendRes = await request(app)
      .patch(`/api/v1/admin/customers/${testCustomerId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'SUSPENDED', reason: 'Automated QA suspension check' });

    expect(suspendRes.status).toBe(200);
    expect(suspendRes.body.data.status).toBe('SUSPENDED');

    // 3. Existing customer session should be immediately invalidated
    const meAfterSuspend = await request(app)
      .get('/api/v1/customers/me')
      .set('Cookie', customerCookies);
    expect(meAfterSuspend.status).toBe(401);

    // 4. Customer login should be blocked while suspended
    const loginWhileSuspended = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: testEmail, password: testPassword });
    expect(loginWhileSuspended.status).toBe(401);

    // 5. Verify AuditLog entry was recorded
    const suspendAudit = await prisma.auditLog.findFirst({
      where: {
        entityType: 'Customer',
        entityId: testCustomerId,
        action: 'USER_SUSPENDED',
        adminId: adminUserId,
      },
    });
    expect(suspendAudit).not.toBeNull();

    // 6. Reactivate user via Admin API
    const activateRes = await request(app)
      .patch(`/api/v1/admin/customers/${testCustomerId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'ACTIVE', reason: 'Automated QA reactivation' });

    expect(activateRes.status).toBe(200);
    expect(activateRes.body.data.status).toBe('ACTIVE');

    // 7. Customer can log in again after reactivation
    const loginAfterActivate = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: testEmail, password: testPassword });
    expect(loginAfterActivate.status).toBe(200);
  });
});
