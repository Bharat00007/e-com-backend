"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.adminCouponUpdateSchema = exports.adminCategoryUpdateSchema = exports.adminInventoryAdjustmentSchema = exports.adminCouponSchema = exports.adminReviewModerateSchema = exports.adminOrderStatusSchema = exports.adminCategorySchema = exports.adminVariantStockSchema = exports.adminProductUpdateSchema = exports.customerProfileUpdateSchema = exports.adminProductSchema = exports.subscriptionCreateSchema = exports.reviewCreateSchema = exports.verifyPaymentSchema = exports.checkoutCreateOrderSchema = exports.cartUpdateSchema = exports.cartAddSchema = exports.addressSchema = exports.loginSchema = exports.resendOtpSchema = exports.verifyOtpSchema = exports.registerSchema = void 0;
exports.normalizeIndianMobile = normalizeIndianMobile;
exports.isValidEmail = isValidEmail;
const zod_1 = require("zod");
const INDIAN_MOBILE_REGEX = /^(?:\+?91|0)?([6-9]\d{9})$/;
function normalizeIndianMobile(raw) {
    const cleaned = raw.trim().replace(/[\s\-()]/g, '');
    const match = INDIAN_MOBILE_REGEX.exec(cleaned);
    return match ? match[1] : null;
}
function isValidEmail(raw) {
    return zod_1.z.string().email().safeParse(raw.trim()).success;
}
exports.registerSchema = zod_1.z.object({
    body: zod_1.z
        .object({
        fullName: zod_1.z
            .string()
            .trim()
            .min(2, 'Full name must be at least 2 characters')
            .max(100, 'Full name must be under 100 characters'),
        email: zod_1.z.string().trim().toLowerCase().email('Please enter a valid email address'),
        phone: zod_1.z.string().trim().optional(),
        password: zod_1.z
            .string()
            .min(8, 'Password must be at least 8 characters')
            .max(128, 'Password must be under 128 characters'),
        marketingConsent: zod_1.z.boolean().optional().default(false),
    })
        .strict()
        .superRefine((data, ctx) => {
        if (data.phone && !normalizeIndianMobile(data.phone)) {
            ctx.addIssue({
                code: zod_1.z.ZodIssueCode.custom,
                path: ['phone'],
                message: 'Please enter a valid 10-digit Indian mobile number',
            });
        }
    }),
});
exports.verifyOtpSchema = zod_1.z.object({
    body: zod_1.z
        .object({
        email: zod_1.z.string().trim().toLowerCase().email('Please enter a valid email address'),
        otp: zod_1.z
            .string()
            .trim()
            .regex(/^[0-9]{6}$/, 'Verification code must be 6 numeric digits'),
    })
        .strict(),
});
exports.resendOtpSchema = zod_1.z.object({
    body: zod_1.z
        .object({
        email: zod_1.z.string().trim().toLowerCase().email('Please enter a valid email address'),
    })
        .strict(),
});
exports.loginSchema = zod_1.z.object({
    body: zod_1.z
        .object({
        identifier: zod_1.z.string().trim().min(3, 'Email address is required').optional(),
        email: zod_1.z.string().trim().toLowerCase().email('Please enter a valid email address').optional(),
        password: zod_1.z.string().min(1, 'Password is required'),
        rememberMe: zod_1.z.boolean().optional(),
    })
        .strict()
        .superRefine((data, ctx) => {
        if (!data.email && !data.identifier) {
            ctx.addIssue({
                code: zod_1.z.ZodIssueCode.custom,
                path: ['email'],
                message: 'Email address is required',
            });
        }
    }),
});
exports.addressSchema = zod_1.z.object({
    body: zod_1.z.object({
        label: zod_1.z.string().trim().min(1).max(30).default('Home'),
        recipientName: zod_1.z.string().trim().min(2).max(100),
        phone: zod_1.z.string().trim().min(8).max(15),
        alternatePhone: zod_1.z.string().trim().max(15).optional(),
        addressLine1: zod_1.z.string().trim().min(4).max(200),
        addressLine2: zod_1.z.string().trim().min(2).max(200),
        landmark: zod_1.z.string().trim().max(120).optional(),
        city: zod_1.z.string().trim().min(2).max(80),
        state: zod_1.z.string().trim().min(2).max(80),
        pincode: zod_1.z.string().regex(/^[0-9]{6}$/, 'PIN code must be 6 digits'),
        isDefault: zod_1.z.boolean().optional(),
    }),
});
exports.cartAddSchema = zod_1.z.object({
    body: zod_1.z.object({
        variantId: zod_1.z.string().min(1),
        quantity: zod_1.z.number().int().min(1).max(20).default(1),
        isSubscription: zod_1.z.boolean().default(false),
        frequencyWeeks: zod_1.z.number().int().min(1).max(12).optional(),
    }),
});
exports.cartUpdateSchema = zod_1.z.object({
    body: zod_1.z.object({
        quantity: zod_1.z.number().int().min(0).max(20).optional(),
        isSubscription: zod_1.z.boolean().optional(),
        frequencyWeeks: zod_1.z.number().int().min(1).max(12).optional(),
    }),
});
exports.checkoutCreateOrderSchema = zod_1.z.object({
    body: zod_1.z.object({
        idempotencyKey: zod_1.z.string().min(8).max(100).optional(),
        contactEmail: zod_1.z.string().email(),
        contactPhone: zod_1.z.string().min(8).max(15),
        shippingAddress: zod_1.z.object({
            recipientName: zod_1.z.string().min(2),
            phone: zod_1.z.string().min(8),
            addressLine1: zod_1.z.string().min(4),
            addressLine2: zod_1.z.string().min(2),
            city: zod_1.z.string().min(2),
            state: zod_1.z.string().min(2),
            pincode: zod_1.z.string().regex(/^[0-9]{6}$/),
        }),
        shippingMethod: zod_1.z.enum(['standard', 'express']).default('standard'),
        paymentMethod: zod_1.z.enum(['UPI', 'CARD', 'NETBANKING', 'COD']).default('UPI'),
        couponCode: zod_1.z.string().trim().optional(),
    }),
});
exports.verifyPaymentSchema = zod_1.z.object({
    body: zod_1.z.object({
        orderId: zod_1.z.string().min(1),
        razorpayOrderId: zod_1.z.string().min(1),
        razorpayPaymentId: zod_1.z.string().min(1),
        razorpaySignature: zod_1.z.string().min(1),
    }),
});
exports.reviewCreateSchema = zod_1.z.object({
    body: zod_1.z.object({
        productId: zod_1.z.string().min(1),
        rating: zod_1.z.number().int().min(1).max(5),
        title: zod_1.z.string().trim().max(120).optional(),
        comment: zod_1.z.string().trim().min(5).max(1000),
    }),
});
exports.subscriptionCreateSchema = zod_1.z.object({
    body: zod_1.z.object({
        planId: zod_1.z.string().min(1),
        variantId: zod_1.z.string().min(1),
        quantity: zod_1.z.number().int().min(1).max(10).default(1),
        shippingAddressJson: zod_1.z.record(zod_1.z.unknown()),
    }),
});
exports.adminProductSchema = zod_1.z.object({
    body: zod_1.z.object({
        name: zod_1.z
            .string({ required_error: 'Product name is required' })
            .trim()
            .min(2, 'Product name must contain at least 2 characters')
            .max(160, 'Product name cannot exceed 160 characters'),
        slug: zod_1.z
            .string()
            .trim()
            .min(2, 'URL slug must contain at least 2 characters')
            .max(160)
            .optional()
            .or(zod_1.z.literal('').transform(() => undefined)),
        shortName: zod_1.z
            .string()
            .trim()
            .max(100)
            .optional()
            .or(zod_1.z.literal('').transform(() => undefined)),
        kicker: zod_1.z
            .string()
            .trim()
            .max(100)
            .optional()
            .default('Natural Pet Care')
            .or(zod_1.z.literal('').transform(() => 'Natural Pet Care')),
        subtitle: zod_1.z
            .string()
            .trim()
            .max(200)
            .optional()
            .default('')
            .or(zod_1.z.literal('').transform(() => ''))
            .or(zod_1.z.null().transform(() => '')),
        description: zod_1.z
            .string({ required_error: 'Description is required' })
            .trim()
            .min(10, 'Description must contain at least 10 characters')
            .max(5000, 'Description cannot exceed 5000 characters'),
        categoryId: zod_1.z.string({ required_error: 'Category is required' }).min(1, 'Please select a valid category'),
        petCategory: zod_1.z.enum(['CATS', 'DOGS', 'BOTH']).default('BOTH'),
        badge: zod_1.z
            .string()
            .trim()
            .max(40)
            .nullable()
            .optional()
            .transform((val) => (val && val.trim().length > 0 ? val.trim() : null)),
        secondaryBadge: zod_1.z
            .string()
            .trim()
            .max(40)
            .nullable()
            .optional()
            .transform((val) => (val && val.trim().length > 0 ? val.trim() : null)),
        features: zod_1.z
            .array(zod_1.z.string().trim())
            .default([])
            .or(zod_1.z.string().transform((val) => val
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean))),
        isFeatured: zod_1.z.boolean().default(false),
        isBestseller: zod_1.z.boolean().default(false),
        status: zod_1.z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']).optional().default('ACTIVE'),
        variants: zod_1.z
            .array(zod_1.z.object({
            id: zod_1.z.string().optional(),
            sku: zod_1.z
                .string()
                .trim()
                .min(2, 'SKU must contain at least 2 characters')
                .optional()
                .or(zod_1.z.literal('').transform(() => undefined)),
            packSizeLabel: zod_1.z
                .string({ required_error: 'Pack size label is required' })
                .trim()
                .min(1, 'Pack size label is required'),
            volumeMl: zod_1.z.number().int().positive().max(100000).nullable().optional(),
            weightGrams: zod_1.z.number().int().positive().max(100000).nullable().optional(),
            shippingWeightGrams: zod_1.z.number().int().positive().max(100000).nullable().optional(),
            packagingWeightGrams: zod_1.z.number().int().min(0).max(50000).optional(),
            weightStatus: zod_1.z.enum(['ESTIMATED', 'VERIFIED']).optional(),
            price: zod_1.z
                .number({ required_error: 'Price is required' })
                .int('Price must be an integer in whole rupees')
                .positive('Price must be greater than zero'),
            salePrice: zod_1.z.number().int().positive().nullable().optional(),
            stockQuantity: zod_1.z
                .number()
                .int('Stock quantity must be an integer')
                .min(0, 'Stock quantity cannot be negative')
                .default(0),
            isDefault: zod_1.z.boolean().default(false),
        }))
            .min(1, 'At least one product variant is required'),
    }),
});
exports.customerProfileUpdateSchema = zod_1.z.object({
    body: zod_1.z
        .object({
        fullName: zod_1.z.string().trim().min(2).max(100).optional(),
        phone: zod_1.z.string().trim().optional(),
        marketingConsent: zod_1.z.boolean().optional(),
    })
        .strict()
        .superRefine((data, ctx) => {
        if (data.phone && !normalizeIndianMobile(data.phone)) {
            ctx.addIssue({
                code: zod_1.z.ZodIssueCode.custom,
                path: ['phone'],
                message: 'Please enter a valid 10-digit Indian mobile number',
            });
        }
    }),
});
exports.adminProductUpdateSchema = zod_1.z.object({
    body: zod_1.z
        .object({
        slug: zod_1.z.string().trim().min(2, 'URL slug must contain at least 2 characters').max(160).optional(),
        name: zod_1.z.string().trim().min(2, 'Product name must contain at least 2 characters').max(160).optional(),
        shortName: zod_1.z.string().trim().max(100).optional().or(zod_1.z.literal('').transform(() => undefined)),
        kicker: zod_1.z.string().trim().max(100).optional().or(zod_1.z.literal('').transform(() => 'Natural Pet Care')),
        subtitle: zod_1.z.string().trim().max(200).optional().or(zod_1.z.literal('').transform(() => '')).or(zod_1.z.null().transform(() => '')),
        description: zod_1.z.string().trim().min(10, 'Description must contain at least 10 characters').max(5000).optional(),
        categoryId: zod_1.z.string().min(1, 'Please select a valid category').optional(),
        petCategory: zod_1.z.enum(['CATS', 'DOGS', 'BOTH']).optional(),
        badge: zod_1.z
            .string()
            .trim()
            .max(40)
            .nullable()
            .optional()
            .transform((val) => (val && val.trim().length > 0 ? val.trim() : null)),
        secondaryBadge: zod_1.z
            .string()
            .trim()
            .max(40)
            .nullable()
            .optional()
            .transform((val) => (val && val.trim().length > 0 ? val.trim() : null)),
        features: zod_1.z.array(zod_1.z.string().trim()).optional(),
        isFeatured: zod_1.z.boolean().optional(),
        isBestseller: zod_1.z.boolean().optional(),
        status: zod_1.z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']).optional(),
        variants: zod_1.z
            .array(zod_1.z.object({
            id: zod_1.z.string().optional(),
            sku: zod_1.z.string().trim().min(2, 'SKU must contain at least 2 characters').optional().or(zod_1.z.literal('').transform(() => undefined)),
            packSizeLabel: zod_1.z.string().trim().min(1, 'Pack size label is required'),
            volumeMl: zod_1.z.number().int().positive().max(100000).nullable().optional(),
            weightGrams: zod_1.z.number().int().positive().max(100000).nullable().optional(),
            shippingWeightGrams: zod_1.z.number().int().positive().max(100000).nullable().optional(),
            packagingWeightGrams: zod_1.z.number().int().min(0).max(50000).optional(),
            weightStatus: zod_1.z.enum(['ESTIMATED', 'VERIFIED']).optional(),
            price: zod_1.z.number().int().positive('Price must be greater than zero'),
            salePrice: zod_1.z.number().int().positive().nullable().optional(),
            stockQuantity: zod_1.z.number().int().min(0, 'Stock quantity cannot be negative').default(0),
            isAvailable: zod_1.z.boolean().optional(),
            isDefault: zod_1.z.boolean().default(false),
        }))
            .optional(),
    })
        .strict(),
});
exports.adminVariantStockSchema = zod_1.z.object({
    body: zod_1.z
        .object({
        stockQuantity: zod_1.z.number().int().min(0).max(100000).optional(),
        price: zod_1.z.number().int().positive().max(100000).optional(),
        salePrice: zod_1.z.number().int().positive().max(100000).nullable().optional(),
    })
        .strict(),
});
exports.adminCategorySchema = zod_1.z.object({
    body: zod_1.z
        .object({
        name: zod_1.z.string().trim().min(2).max(80),
        slug: zod_1.z.string().trim().min(2).max(80),
        description: zod_1.z.string().trim().max(300).optional(),
        sortOrder: zod_1.z.number().int().min(0).optional(),
        isActive: zod_1.z.boolean().optional(),
    })
        .strict(),
});
exports.adminOrderStatusSchema = zod_1.z.object({
    body: zod_1.z
        .object({
        status: zod_1.z.enum([
            'PENDING',
            'CONFIRMED',
            'PACKED',
            'SHIPPED',
            'OUT_FOR_DELIVERY',
            'DELIVERED',
            'CANCELLED',
            'REFUNDED',
        ]),
        note: zod_1.z.string().trim().max(500).optional(),
        carrier: zod_1.z.string().trim().max(100).optional(),
        trackingNumber: zod_1.z.string().trim().max(100).optional(),
        carrierTrackingUrl: zod_1.z.string().trim().max(500).optional(),
        estimatedDelivery: zod_1.z.string().optional(),
        paymentStatus: zod_1.z
            .enum([
            'PENDING',
            'AUTHORIZED',
            'CAPTURED',
            'FAILED',
            'REFUNDED',
            'PARTIALLY_REFUNDED',
        ])
            .optional(),
    })
        .strict(),
});
exports.adminReviewModerateSchema = zod_1.z.object({
    body: zod_1.z
        .object({
        status: zod_1.z.enum(['PENDING', 'APPROVED', 'REJECTED']),
    })
        .strict(),
});
exports.adminCouponSchema = zod_1.z.object({
    body: zod_1.z
        .object({
        code: zod_1.z.string().trim().min(3).max(32),
        description: zod_1.z.string().trim().max(200).optional(),
        discountType: zod_1.z.enum(['PERCENTAGE', 'FIXED']),
        discountValue: zod_1.z.number().int().positive().max(10000),
        minOrderValue: zod_1.z.number().int().min(0).default(0),
        maxDiscountCap: zod_1.z.number().int().positive().optional(),
        usageLimit: zod_1.z.number().int().positive().optional(),
        isActive: zod_1.z.boolean().default(true),
    })
        .strict(),
});
exports.adminInventoryAdjustmentSchema = zod_1.z.object({
    body: zod_1.z
        .object({
        variantId: zod_1.z.string().min(1, 'Variant ID is required'),
        adjustmentType: zod_1.z.enum(['SET', 'INCREMENT', 'DECREMENT']),
        quantity: zod_1.z.number().int().min(0, 'Quantity cannot be negative'),
        reason: zod_1.z.enum(['RESTOCK', 'DAMAGE', 'RETURN', 'COUNT_CORRECTION', 'ORDER_FULFILLMENT', 'OTHER']),
        reference: zod_1.z.string().trim().max(100).optional(),
        note: zod_1.z.string().trim().max(500).optional(),
    })
        .strict(),
});
exports.adminCategoryUpdateSchema = zod_1.z.object({
    body: zod_1.z
        .object({
        name: zod_1.z.string().trim().min(2).max(80).optional(),
        slug: zod_1.z.string().trim().min(2).max(80).optional(),
        description: zod_1.z.string().trim().max(300).nullable().optional(),
        imageUrl: zod_1.z.string().trim().url().nullable().optional(),
        sortOrder: zod_1.z.number().int().min(0).optional(),
        isActive: zod_1.z.boolean().optional(),
    })
        .strict(),
});
exports.adminCouponUpdateSchema = zod_1.z.object({
    body: zod_1.z
        .object({
        description: zod_1.z.string().trim().max(200).nullable().optional(),
        discountType: zod_1.z.enum(['PERCENTAGE', 'FIXED']).optional(),
        discountValue: zod_1.z.number().int().positive().max(10000).optional(),
        minOrderValue: zod_1.z.number().int().min(0).optional(),
        maxDiscountCap: zod_1.z.number().int().positive().nullable().optional(),
        usageLimit: zod_1.z.number().int().positive().nullable().optional(),
        isActive: zod_1.z.boolean().optional(),
    })
        .strict(),
});
