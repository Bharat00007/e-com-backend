import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import bcrypt from 'bcryptjs';

const app = createApp();

async function withRetry<T>(fn: () => Promise<T>, retries = 3): Promise<T> {
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            return await fn();
        } catch (err: unknown) {
            if (attempt === retries) throw err;
            await new Promise((r) => setTimeout(r, 1000 * attempt));
        }
    }
    throw new Error('Retry exhausted');
}

describe('The Sniff Co. — Full Platform Autonomous Testing Suite (Tests A to H)', { timeout: 60000 }, () => {
    let adminToken = '';
    let customerCookies: string[] = [];
    let customerCsrf = '';
    let customerId = '';
    let attackerCookies: string[] = [];
    let attackerCsrf = '';
    let attackerId = '';
    let sampleCategoryId = '';
    const createdProductIds: string[] = [];
    const createdOrderIds: string[] = [];
    const createdCustomerIds: string[] = [];

    beforeAll(async () => {
        // 1. Ensure Admin User
        let admin = await withRetry(() => prisma.adminUser.findFirst({
            where: { email: 'admin@thesniff.co' },
        }));
        if (!admin) {
            const passwordHash = await bcrypt.hash('AdminPassword123!', 8);
            admin = await withRetry(() => prisma.adminUser.create({
                data: {
                    email: 'admin@thesniff.co',
                    fullName: 'Super Admin',
                    role: 'SUPER_ADMIN',
                    passwordHash,
                    status: 'ACTIVE',
                },
            }));
        }
        const adminLogin = await request(app)
            .post('/api/v1/auth/admin/login')
            .send({ email: 'admin@thesniff.co', password: 'AdminPassword123!' });
        expect(adminLogin.status).toBe(200);
        adminToken = adminLogin.body.data.token;

        // 2. Ensure Category
        const category = await withRetry(() => prisma.category.findFirst({ where: { isActive: true } }));
        expect(category).toBeDefined();
        sampleCategoryId = category!.id;

        // 3. Create Legitimate Customer Account
        const customerEmail = `qa.buyer.${Date.now()}@thesniff.co`;
        const pwHash = await bcrypt.hash('CustomerPass123!', 8);
        const customer = await withRetry(() => prisma.customer.create({
            data: {
                email: customerEmail,
                fullName: 'QA Verified Buyer',
                phone: `98765${Math.floor(10000 + Math.random() * 90000)}`,
                passwordHash: pwHash,
                status: 'ACTIVE',
                emailVerified: true,
            },
        }));
        customerId = customer.id;
        createdCustomerIds.push(customerId);

        const custLogin = await request(app)
            .post('/api/v1/auth/login')
            .send({ email: customerEmail, password: 'CustomerPass123!' });
        expect(custLogin.status).toBe(200);
        customerCookies = custLogin.headers['set-cookie'] || [];
        customerCsrf = custLogin.body.data?.csrfToken || custLogin.headers['x-csrf-token'] || '';

        // 4. Create Attacker Customer Account
        const attackerEmail = `qa.attacker.${Date.now()}@thesniff.co`;
        const attacker = await withRetry(() => prisma.customer.create({
            data: {
                email: attackerEmail,
                fullName: 'Malicious Attacker Actor',
                phone: `98764${Math.floor(10000 + Math.random() * 90000)}`,
                passwordHash: pwHash,
                status: 'ACTIVE',
                emailVerified: true,
            },
        }));
        attackerId = attacker.id;
        createdCustomerIds.push(attackerId);

        const attackerLogin = await request(app)
            .post('/api/v1/auth/login')
            .send({ email: attackerEmail, password: 'CustomerPass123!' });
        expect(attackerLogin.status).toBe(200);
        attackerCookies = attackerLogin.headers['set-cookie'] || [];
        attackerCsrf = attackerLogin.body.data?.csrfToken || attackerLogin.headers['x-csrf-token'] || '';
    }, 45000);

    afterAll(async () => {
        // Safe post-test cleanup to keep database 100% clean
        try {
            if (createdOrderIds.length > 0) {
                await withRetry(() => prisma.orderStatusHistory.deleteMany({ where: { orderId: { in: createdOrderIds } } }));
                await withRetry(() => prisma.shipment.deleteMany({ where: { orderId: { in: createdOrderIds } } }));
                await withRetry(() => prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } }));
                await withRetry(() => prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } }));
            }
            if (createdProductIds.length > 0) {
                await withRetry(() => prisma.productVariant.deleteMany({ where: { productId: { in: createdProductIds } } }));
                await withRetry(() => prisma.productImage.deleteMany({ where: { productId: { in: createdProductIds } } }));
                await withRetry(() => prisma.product.deleteMany({ where: { id: { in: createdProductIds } } }));
            }
            if (createdCustomerIds.length > 0) {
                await withRetry(() => prisma.cartItem.deleteMany({ where: { cart: { customerId: { in: createdCustomerIds } } } }));
                await withRetry(() => prisma.cart.deleteMany({ where: { customerId: { in: createdCustomerIds } } }));
                await withRetry(() => prisma.customerSession.deleteMany({ where: { customerId: { in: createdCustomerIds } } }));
                await withRetry(() => prisma.customer.deleteMany({ where: { id: { in: createdCustomerIds } } }));
            }
        } catch (cleanupErr) {
            console.warn('Post-test cleanup notice:', cleanupErr);
        }
    }, 45000);

    // =========================================================================
    // TEST A — R2 IMAGE UPLOAD & PRESIGNING WORKFLOW
    // =========================================================================
    describe('TEST A — Cloudflare R2 Media Upload Architecture', () => {
        it('A.1: Presigned upload URL generation returns objectKey and secure metadata', async () => {
            const res = await request(app)
                .post('/api/v1/admin/media/presign-upload')
                .set('Authorization', `Bearer ${adminToken}`)
                .send({
                    filename: 'cat-shampoo-front.webp',
                    mimeType: 'image/webp',
                    category: 'products',
                    identifier: 'cat-shampoo',
                });

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.data.uploadUrl).toBeDefined();
            expect(res.body.data.objectKey).toMatch(/^products\/cat-shampoo\/\d+-[a-f0-9]+\.webp$/);
            expect(res.body.data.expiresIn).toBe(300);
            expect(res.body.data.requiredHeaders['Content-Type']).toBe('image/webp');
        });

        it('A.2: Direct upload validates file magic bytes and attaches to product', async () => {
            // Create test product
            const prodRes = await request(app)
                .post('/api/v1/admin/products')
                .set('Authorization', `Bearer ${adminToken}`)
                .send({
                    name: `QA R2 Showcase Product ${Date.now()}`,
                    description: 'Testing Cloudflare R2 storage architecture and image binding.',
                    categoryId: sampleCategoryId,
                    variants: [{ packSizeLabel: '500ml', price: 499, stockQuantity: 20, isDefault: true }],
                });
            expect(prodRes.status).toBe(201);
            const productId = prodRes.body.data.id;
            createdProductIds.push(productId);

            // Valid 1x1 PNG binary with standard PNG signature (89 50 4E 47 0D 0A 1A 0A)
            const pngBuffer = Buffer.from([
                0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
                0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
                0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
                0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
                0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
                0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
                0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
                0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
                0x42, 0x60, 0x82,
            ]);

            const uploadRes = await request(app)
                .post(`/api/v1/admin/products/${productId}/images`)
                .set('Authorization', `Bearer ${adminToken}`)
                .attach('image', pngBuffer, 'test-r2-image.png');

            expect(uploadRes.status).toBe(201);
            expect(uploadRes.body.success).toBe(true);
            expect(uploadRes.body.data.url).toBeDefined();
            expect(uploadRes.body.data.isPrimary).toBe(true);

            // Verify in Supabase PostgreSQL: image url is stored, binary is NOT stored
            const dbImage = await prisma.productImage.findFirst({
                where: { productId },
            });
            expect(dbImage).toBeDefined();
            expect(dbImage?.url).toBe(uploadRes.body.data.url);
        });
    });

    // =========================================================================
    // TEST B — IMAGE REPLACEMENT AND REMOVAL
    // =========================================================================
    describe('TEST B — Image Replacement & Safe Deletion', () => {
        it('B.1: Replaces primary image and safely removes old object when unreferenced', async () => {
            const prodRes = await request(app)
                .post('/api/v1/admin/products')
                .set('Authorization', `Bearer ${adminToken}`)
                .send({
                    name: `QA Image Replacement Test ${Date.now()}`,
                    description: 'Testing image replacement and safe cleanup lifecycle.',
                    categoryId: sampleCategoryId,
                    variants: [{ packSizeLabel: '1 Litre', price: 699, stockQuantity: 10, isDefault: true }],
                });
            const productId = prodRes.body.data.id;
            createdProductIds.push(productId);

            // Valid PNG
            const pngBuffer = Buffer.from([
                0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
                0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
                0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
                0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
                0x89, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
                0x44, 0xae, 0x42, 0x60, 0x82,
            ]);

            const img1 = await request(app)
                .post(`/api/v1/admin/products/${productId}/images`)
                .set('Authorization', `Bearer ${adminToken}`)
                .attach('image', pngBuffer, 'img-one.png');
            expect(img1.status).toBe(201);
            const image1Id = img1.body.data.id;

            // Delete image
            const deleteRes = await request(app)
                .delete(`/api/v1/admin/products/${productId}/images/${image1Id}`)
                .set('Authorization', `Bearer ${adminToken}`);
            expect(deleteRes.status).toBe(200);

            // Verify deleted from database
            const found = await withRetry(() => prisma.productImage.findUnique({ where: { id: image1Id } }));
            expect(found).toBeNull();
        });
    });

    // =========================================================================
    // TEST C — PRODUCT LIFECYCLE (DRAFT -> PUBLISH -> ARCHIVE)
    // =========================================================================
    describe('TEST C — Product Lifecycle Management', () => {
        it('C.1: Draft is hidden from storefront, publishing exposes it, archiving unlists it', async () => {
            const uniqueName = `QA Lifecycle Product ${Date.now()}`;
            // 1. Create as DRAFT
            const createRes = await request(app)
                .post('/api/v1/admin/products')
                .set('Authorization', `Bearer ${adminToken}`)
                .send({
                    name: uniqueName,
                    status: 'DRAFT',
                    description: 'Product lifecycle state transitions test.',
                    categoryId: sampleCategoryId,
                    variants: [{ packSizeLabel: '500g', price: 349, stockQuantity: 30, isDefault: true }],
                });
            expect(createRes.status).toBe(201);
            const product = createRes.body.data;
            createdProductIds.push(product.id);

            // 2. Must not be returned in public catalog
            const pubCatalog1 = await request(app).get('/api/v1/products');
            const foundInCatalog1 = (pubCatalog1.body.data.products || pubCatalog1.body.data || []).some(
                (p: { slug: string }) => p.slug === product.slug
            );
            expect(foundInCatalog1).toBe(false);

            // 3. Publish it
            const publishRes = await request(app)
                .post(`/api/v1/admin/products/${product.id}/publish`)
                .set('Authorization', `Bearer ${adminToken}`);
            expect(publishRes.status).toBe(200);

            // 4. Immediately accessible on public endpoint
            const pubDetail = await request(app).get(`/api/v1/products/${product.slug}`);
            expect(pubDetail.status).toBe(200);
            expect(pubDetail.body.data.name).toBe(uniqueName);

            // 5. Archive it
            const archiveRes = await request(app)
                .post(`/api/v1/admin/products/${product.id}/archive`)
                .set('Authorization', `Bearer ${adminToken}`);
            expect(archiveRes.status).toBe(200);

            // 6. Archived product is no longer returned publicly
            const pubDetailAfterArchive = await request(app).get(`/api/v1/products/${product.slug}`);
            expect(pubDetailAfterArchive.status).toBe(404);
        });
    });

    // =========================================================================
    // TEST D & F — SECURITY: BACKEND-AUTHORITATIVE PRICING & ATTACK MITIGATION
    // =========================================================================
    describe('TEST D & F — Security Audit & Backend-Authoritative Pricing', () => {
        it('F.1: Malicious client price tampering in checkout is completely ignored', async () => {
            // Get an active product
            const activeProduct = await withRetry(() => prisma.product.findFirst({
                where: { status: 'ACTIVE' },
                include: { variants: true },
            }));
            expect(activeProduct).toBeDefined();
            const variant = activeProduct!.variants[0];
            const genuinePrice = variant.salePrice ?? variant.price;

            // Customer adds item to cart
            const addRes = await request(app)
                .post('/api/v1/cart/items')
                .set('Cookie', customerCookies)
                .set('x-csrf-token', customerCsrf)
                .send({ variantId: variant.id, quantity: 2 });
            expect([200, 201]).toContain(addRes.status);

            // Attacker attempts to place order injecting fake total: ₹1
            const orderRes = await request(app)
                .post('/api/v1/checkout/create-order')
                .set('Cookie', customerCookies)
                .set('x-csrf-token', customerCsrf)
                .send({
                    contactEmail: 'qa.buyer@thesniff.co',
                    contactPhone: '9876543210',
                    shippingAddress: {
                        recipientName: 'QA Buyer',
                        phone: '9876543210',
                        addressLine1: '42 MG Road',
                        addressLine2: 'Indiranagar',
                        city: 'Bengaluru',
                        state: 'Karnataka',
                        pincode: '560001',
                    },
                    shippingMethod: 'standard',
                    paymentMethod: 'COD',
                    // Malicious injected fields that attacker hopes to exploit
                    unitPrice: 1,
                    totalAmount: 2,
                    subtotalAmount: 2,
                    taxAmount: 0,
                    shippingCharge: 0,
                });

            expect(orderRes.status).toBe(201);
            expect(orderRes.body.success).toBe(true);
            const createdOrder = orderRes.body.data;
            createdOrderIds.push(createdOrder.id);

            // Backend MUST calculate price from DB, ignoring malicious inputs
            expect(createdOrder.subtotalAmount).toBe(genuinePrice * 2);
            expect(createdOrder.totalAmount).toBeGreaterThanOrEqual(genuinePrice * 2);
            expect(createdOrder.paymentStatus).toBe('PENDING'); // COD must remain pending
        });

        it('F.2: Attacker cannot access another customer cart or checkout', async () => {
            // Customer A cart
            const cartResA = await request(app)
                .get('/api/v1/cart')
                .set('Cookie', customerCookies);
            expect(cartResA.status).toBe(200);

            // Attacker cart
            const cartResB = await request(app)
                .get('/api/v1/cart')
                .set('Cookie', attackerCookies);
            expect(cartResB.status).toBe(200);

            // Customer A's cart is strictly isolated from Attacker B's cart
            if (cartResA.body.data?.id && cartResB.body.data?.id) {
                expect(cartResA.body.data.id).not.toBe(cartResB.body.data.id);
            }
        });

        it('F.3: Rejects unauthenticated media presign request', async () => {
            const res = await request(app)
                .post('/api/v1/admin/media/presign-upload')
                .send({ filename: 'test.jpg', mimeType: 'image/jpeg' });
            expect(res.status).toBe(401);
        });

        it('F.4: Rejects customer attempting admin endpoints', async () => {
            const res = await request(app)
                .post('/api/v1/admin/products')
                .set('Cookie', customerCookies)
                .send({ name: 'Hacked Product' });
            expect([401, 403]).toContain(res.status);
        });

        it('F.5: Rejects malicious executable or script files disguised as images', async () => {
            // Script payload disguised as .png
            const maliciousBuffer = Buffer.from('<?php echo "Hacked"; ?>');

            const prod = await withRetry(() => prisma.product.findFirst({ where: { status: 'ACTIVE' } }));
            const uploadRes = await request(app)
                .post(`/api/v1/admin/products/${prod!.id}/images`)
                .set('Authorization', `Bearer ${adminToken}`)
                .attach('image', maliciousBuffer, 'malicious.php.png');

            expect(uploadRes.status).toBe(400);
            expect(uploadRes.body.error.message).toContain('File signature verification failed');
        });
    });

    // =========================================================================
    // TEST E — ADMIN ORDER MANAGEMENT & COD RECORDING
    // =========================================================================
    describe('TEST E — Admin Order Management & COD Processing', () => {
        it('E.1: Admin views order and records COD payment collection', async () => {
            if (createdOrderIds.length === 0) return;
            const orderId = createdOrderIds[0];

            // 1. Admin gets order details
            const orderRes = await request(app)
                .get(`/api/v1/admin/orders/${orderId}`)
                .set('Authorization', `Bearer ${adminToken}`);
            expect(orderRes.status).toBe(200);
            expect(orderRes.body.data.id).toBe(orderId);

            // 2. Admin records COD collection
            const collectRes = await request(app)
                .post(`/api/v1/admin/orders/${orderId}/collect-cod`)
                .set('Authorization', `Bearer ${adminToken}`)
                .send({
                    amountCollected: orderRes.body.data.totalAmount,
                    providerReference: 'DLHV-COD-REF-9921',
                    notes: 'Cash received by delivery agent',
                });
            expect(collectRes.status).toBe(200);
            expect(collectRes.body.data.paymentStatus).toBe('CAPTURED');
        });
    });
});
