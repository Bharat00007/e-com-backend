import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';

const app = createApp();

const EXPECTED_SIX = [
    {
        name: '3 IN 1 SHAMPOO',
        slug: '3-in-1-shampoo',
        petCategory: null,
        prefix: 'products/3-in-1-shampoo/',
    },
    {
        name: 'DRY SHAMPOO',
        slug: 'dry-shampoo',
        petCategory: null,
        prefix: 'products/dry-shampoo/',
    },
    {
        name: 'SOFT & SILKY SHAMPOO FOR CATS (GREEN APPLE)',
        slug: 'soft-silky-shampoo-for-cats-green-apple',
        petCategory: 'CATS',
        prefix: 'products/soft-silky-shampoo-for-cats-green-apple/',
    },
    {
        name: 'SOFT & SILKY SHAMPOO FOR CATS (ROSE)',
        slug: 'soft-silky-shampoo-for-cats-rose',
        petCategory: 'CATS',
        prefix: 'products/soft-silky-shampoo-for-cats-rose/',
    },
    {
        name: 'SOFT & SILKY SHAMPOO FOR DOGS (GREEN APPLE)',
        slug: 'soft-silky-shampoo-for-dogs-green-apple',
        petCategory: 'DOGS',
        prefix: 'products/soft-silky-shampoo-for-dogs-green-apple/',
    },
    {
        name: 'SOFT & SILKY SHAMPOO FOR DOGS (ROSE)',
        slug: 'soft-silky-shampoo-for-dogs-rose',
        petCategory: 'DOGS',
        prefix: 'products/soft-silky-shampoo-for-dogs-rose/',
    },
];

describe('Cloudflare R2 Migration & Six Coming Soon Products Verification', { timeout: 60000 }, () => {
    let r2Base = '';

    beforeAll(() => {
        r2Base = (process.env.R2_PUBLIC_BASE_URL || 'https://pub-a819157930004994bc15a67f7d5a6909.r2.dev').replace(/\/$/, '');
    });

    it('1. Zero ProductImage rows reference /uploads/ and all use R2 URLs with objectKey', async () => {
        const localCount = await prisma.productImage.count({
            where: { url: { startsWith: '/uploads' } },
        });
        expect(localCount).toBe(0);

        const allImages = await prisma.productImage.findMany();
        expect(allImages.length).toBeGreaterThanOrEqual(38); // 8 existing + 30 coming soon
        for (const img of allImages) {
            expect(img.url.startsWith(r2Base)).toBe(true);
            expect(img.objectKey).toBeTruthy();
        }
    });

    it('2. GET /api/v1/products/coming-soon returns all 6 exact products with 5 R2 images each and 0 variants', async () => {
        const res = await request(app).get('/api/v1/products/coming-soon');
        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        const list = res.body.data as Array<Record<string, unknown>>;
        expect(list.length).toBe(6);

        for (const spec of EXPECTED_SIX) {
            const found = list.find((p) => p.slug === spec.slug);
            expect(found).toBeDefined();
            expect(found!.name).toBe(spec.name);
            expect(found!.status).toBe('COMING_SOON');
            expect(found!.isPurchasable).toBe(false);
            expect(found!.petCategory).toBe(spec.petCategory);
            expect((found!.variants as unknown[]).length).toBe(0);
            const imgs = found!.images as Array<{ url: string; objectKey: string; isPrimary: boolean; sortOrder: number }>;
            expect(imgs.length).toBe(5);
            expect(imgs[0].isPrimary).toBe(true);
            for (const img of imgs) {
                expect(img.objectKey.startsWith(spec.prefix)).toBe(true);
                expect(img.url).toBe(`${r2Base}/${img.objectKey}`);
            }
        }
    });

    it('3. Category filtering places Cat and Dog Coming Soon shampoos accurately without leaking', async () => {
        const catsRes = await request(app).get('/api/v1/products?category=cats');
        expect(catsRes.status).toBe(200);
        const catSlugs = (catsRes.body.data as Array<{ slug: string }>).map((p) => p.slug);
        expect(catSlugs).toContain('soft-silky-shampoo-for-cats-green-apple');
        expect(catSlugs).toContain('soft-silky-shampoo-for-cats-rose');
        expect(catSlugs).not.toContain('soft-silky-shampoo-for-dogs-green-apple');
        expect(catSlugs).not.toContain('soft-silky-shampoo-for-dogs-rose');
        expect(catSlugs).not.toContain('3-in-1-shampoo');
        expect(catSlugs).not.toContain('dry-shampoo');

        const dogsRes = await request(app).get('/api/v1/products?category=dogs');
        expect(dogsRes.status).toBe(200);
        const dogSlugs = (dogsRes.body.data as Array<{ slug: string }>).map((p) => p.slug);
        expect(dogSlugs).toContain('soft-silky-shampoo-for-dogs-green-apple');
        expect(dogSlugs).toContain('soft-silky-shampoo-for-dogs-rose');
        expect(dogSlugs).not.toContain('soft-silky-shampoo-for-cats-green-apple');
        expect(dogSlugs).not.toContain('soft-silky-shampoo-for-cats-rose');
        expect(dogSlugs).not.toContain('3-in-1-shampoo');
        expect(dogSlugs).not.toContain('dry-shampoo');
    });

    it('4. Individual detail endpoint serves Coming Soon products dynamically', async () => {
        for (const spec of EXPECTED_SIX) {
            const res = await request(app).get(`/api/v1/products/${spec.slug}`);
            expect(res.status).toBe(200);
            expect(res.body.data.name).toBe(spec.name);
            expect(res.body.data.status).toBe('COMING_SOON');
            expect(res.body.data.images.length).toBe(5);
        }
    });

    it('5. Backend rejects direct Cart API submission for Coming Soon product ID or variant', async () => {
        const comingSoonProd = await prisma.product.findUnique({ where: { slug: '3-in-1-shampoo' } });
        expect(comingSoonProd).toBeDefined();

        const res = await request(app)
            .post('/api/v1/cart/items')
            .send({ variantId: comingSoonProd!.id, quantity: 1 });
        expect([400, 404]).toContain(res.status);
    });
});
