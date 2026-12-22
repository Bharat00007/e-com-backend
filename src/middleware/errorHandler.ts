import { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../utils/errors';
import { env } from '../config/env';

function formatValidationFieldLabel(fieldKey: string): string {
    const parts = fieldKey.split('.');
    const last = parts[parts.length - 1];
    const labelMap: Record<string, string> = {
        name: 'Product Name',
        slug: 'URL Slug',
        shortName: 'Short Name',
        kicker: 'Kicker',
        subtitle: 'Subtitle',
        description: 'Description',
        categoryId: 'Category',
        petCategory: 'Pet Target',
        badge: 'Badge Label',
        secondaryBadge: 'Secondary Badge Label',
        sku: 'Variant SKU',
        packSizeLabel: 'Variant Pack Size',
        price: 'Price',
        salePrice: 'Sale Price',
        stockQuantity: 'Stock Quantity',
        variants: 'Product Variants',
    };
    return labelMap[last] || (last.charAt(0).toUpperCase() + last.slice(1));
}

export function errorHandler(
    err: unknown,
    _req: Request,
    res: Response,
    _next: NextFunction
): void {
    if (err instanceof AppError) {
        res.status(err.statusCode).json({
            success: false,
            error: {
                code: err.code,
                message: err.message,
                ...(err.details ? { details: err.details } : {}),
            },
        });
        return;
    }

    if (err instanceof SyntaxError && 'body' in err) {
        res.status(400).json({
            success: false,
            error: {
                code: 'INVALID_JSON',
                message: 'Malformed JSON request body',
            },
        });
        return;
    }

    if (err instanceof ZodError) {
        const fieldErrors: Record<string, string[]> = {};
        for (const issue of err.issues) {
            const pathParts = issue.path[0] === 'body' ? issue.path.slice(1) : issue.path;
            const fieldKey = pathParts.length > 0 ? pathParts.join('.') : 'form';
            if (!fieldErrors[fieldKey]) {
                fieldErrors[fieldKey] = [];
            }
            fieldErrors[fieldKey].push(issue.message);
        }
        const firstField = Object.keys(fieldErrors)[0];
        let firstMessage = 'Please check your input and try again.';
        if (firstField && fieldErrors[firstField].length > 0) {
            const rawMsg = fieldErrors[firstField][0];
            const label = formatValidationFieldLabel(firstField);
            firstMessage = `${label}: ${rawMsg}`;
        }

        res.status(400).json({
            success: false,
            error: {
                code: 'VALIDATION_ERROR',
                message: firstMessage,
                details: fieldErrors,
            },
        });
        return;
    }

    if (
        err &&
        typeof err === 'object' &&
        'name' in err &&
        (err as { name?: string }).name === 'MulterError'
    ) {
        res.status(400).json({
            success: false,
            error: {
                code: 'UPLOAD_ERROR',
                message: 'Invalid file upload or file exceeds 5 MB limit.',
            },
        });
        return;
    }

    if (err && typeof err === 'object' && 'code' in err) {
        const code = (err as { code?: string }).code;
        if (code === 'P1001' || code === 'P1002' || code === 'P1008' || code === 'P1017' || code === 'P2024') {
            res.status(503).json({
                success: false,
                error: {
                    code: 'DATABASE_UNAVAILABLE',
                    message: 'Database connection temporarily unavailable. Please try again.',
                },
            });
            return;
        }
        if (code === 'P2002') {
            res.status(409).json({
                success: false,
                error: {
                    code: 'DUPLICATE_RECORD',
                    message: 'A record with these details already exists.',
                },
            });
            return;
        }
        if (code === 'P2025') {
            res.status(404).json({
                success: false,
                error: {
                    code: 'NOT_FOUND',
                    message: 'Requested record was not found.',
                },
            });
            return;
        }
    }

    if (
        err instanceof Error &&
        (err.name.startsWith('PrismaClient') ||
            /Error querying the database|FATAL:|ENOTFOUND|ECONNREFUSED|Can't reach database server/i.test(err.message))
    ) {
        console.error('Database error:', err.message);
        res.status(503).json({
            success: false,
            error: {
                code: 'DATABASE_UNAVAILABLE',
                message: 'Database connection temporarily unavailable. Please try again.',
            },
        });
        return;
    }

    console.error(
        'Unhandled error:',
        env.NODE_ENV === 'production'
            ? err instanceof Error
                ? err.message
                : 'Unknown error'
            : err
    );
    res.status(500).json({
        success: false,
        error: {
            code: 'INTERNAL_SERVER_ERROR',
            message:
                env.NODE_ENV === 'production'
                    ? 'An unexpected error occurred'
                    : err instanceof Error
                        ? err.message
                        : 'Internal server error',
        },
    });
}
