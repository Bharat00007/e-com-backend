import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import {
    S3Client,
    PutObjectCommand,
    HeadObjectCommand,
    DeleteObjectCommand,
    type HeadObjectCommandOutput,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env';
import { BadRequestError } from '../utils/errors';

// ============================================================================
// CONSTANTS & SECURITY LIMITS
// ============================================================================
export const ALLOWED_MIME_TYPES = new Set([
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/avif',
]);

export const ALLOWED_EXTENSIONS = new Set([
    '.jpg',
    '.jpeg',
    '.png',
    '.webp',
    '.avif',
]);

export const MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024; // 20 MB
export const PRESIGNED_URL_EXPIRES_IN_SECONDS = 300; // 5 minutes

export interface R2UploadResult {
    objectKey: string;
    publicUrl: string;
    provider: 'cloudflare-r2' | 'local-fallback';
    sizeBytes: number;
    mimeType: string;
    etag?: string;
}

export interface PresignedUploadResponse {
    uploadUrl: string;
    objectKey: string;
    publicUrl: string;
    expiresIn: number;
    requiredHeaders: Record<string, string>;
    provider: 'cloudflare-r2' | 'local-fallback';
}

// ============================================================================
// MAGIC BYTE / FILE SIGNATURE VALIDATION (Prevents stored XSS / Polyglot files)
// ============================================================================
export function verifyFileSignature(buffer: Buffer, mimeType: string): boolean {
    if (buffer.length < 12) return false;

    // JPEG: FF D8 FF
    if (mimeType === 'image/jpeg') {
        return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    }

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (mimeType === 'image/png') {
        return (
            buffer[0] === 0x89 &&
            buffer[1] === 0x50 &&
            buffer[2] === 0x4e &&
            buffer[3] === 0x47 &&
            buffer[4] === 0x0d &&
            buffer[5] === 0x0a &&
            buffer[6] === 0x1a &&
            buffer[7] === 0x0a
        );
    }

    // WebP: RIFF....WEBP (52 49 46 46 .... 57 45 42 50)
    if (mimeType === 'image/webp') {
        const isRiff =
            buffer[0] === 0x52 &&
            buffer[1] === 0x49 &&
            buffer[2] === 0x46 &&
            buffer[3] === 0x46;
        const isWebp =
            buffer[8] === 0x57 &&
            buffer[9] === 0x45 &&
            buffer[10] === 0x42 &&
            buffer[11] === 0x50;
        return isRiff && isWebp;
    }

    // AVIF: bytes 4-11 contain ftypavif or ftypmif1
    if (mimeType === 'image/avif') {
        const brand = buffer.toString('utf8', 4, 12);
        return brand.includes('ftyp') && (brand.includes('avif') || brand.includes('mif1'));
    }

    return false;
}

// ============================================================================
// CLOUDFLARE R2 MEDIA SERVICE
// ============================================================================
class R2MediaService {
    private s3Client: S3Client | null = null;
    private readonly bucket: string;
    private readonly endpoint: string;
    private readonly publicBaseUrl: string;
    private readonly isConfigured: boolean;

    constructor() {
        const accessKeyId = env.R2_ACCESS_KEY_ID || env.S3_ACCESS_KEY_ID || '';
        const secretAccessKey = env.R2_SECRET_ACCESS_KEY || env.S3_SECRET_ACCESS_KEY || '';
        this.bucket = env.R2_BUCKET_NAME || env.S3_BUCKET || 'sniff-co';

        // Extract account ID or endpoint
        let endpoint = env.R2_S3_ENDPOINT || env.S3_ENDPOINT || '';
        const accountId = env.R2_ACCOUNT_ID || this.extractAccountId(endpoint);
        if (!endpoint && accountId) {
            endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
        }
        this.endpoint = endpoint;

        // Public delivery URL (custom domain or r2.dev public bucket or fallback)
        this.publicBaseUrl =
            env.R2_PUBLIC_BASE_URL ||
            (this.endpoint && this.bucket
                ? `${this.endpoint.replace(/\/$/, '')}/${this.bucket}`
                : '');

        // Determine whether real credentials are present (not empty, not dummy 'your_...')
        this.isConfigured = Boolean(
            accessKeyId &&
            !accessKeyId.startsWith('your_') &&
            secretAccessKey &&
            !secretAccessKey.startsWith('your_') &&
            this.endpoint &&
            this.bucket
        );

        if (this.isConfigured) {
            this.s3Client = new S3Client({
                region: 'auto',
                endpoint: this.endpoint,
                credentials: {
                    accessKeyId,
                    secretAccessKey,
                },
                forcePathStyle: true,
            });
        }
    }

    private extractAccountId(endpoint: string): string {
        const match = endpoint.match(/https:\/\/([a-f0-9]+)\.r2\.cloudflarestorage\.com/i);
        return match ? match[1] : '';
    }

    public isR2Live(): boolean {
        return this.isConfigured && this.s3Client !== null;
    }

    public getBucketName(): string {
        return this.bucket;
    }

    public getPublicBaseUrl(): string {
        return this.publicBaseUrl;
    }

    // ========================================================================
    // SANITIZATION & OBJECT KEY GENERATION
    // ========================================================================
    public generateObjectKey(
        category: 'products' | 'categories' | 'banners' | 'general',
        identifier: string,
        originalname: string
    ): string {
        const ext = path.extname(originalname).toLowerCase();
        const safeExt = ALLOWED_EXTENSIONS.has(ext) ? ext : '.jpg';
        const safeIdentifier = identifier
            .toLowerCase()
            .replace(/[^a-z0-9_-]/g, '-')
            .replace(/-+/g, '-')
            .slice(0, 60);

        const timestamp = Date.now();
        const randomHex = crypto.randomBytes(4).toString('hex');
        return `${category}/${safeIdentifier}/${timestamp}-${randomHex}${safeExt}`;
    }

    public resolvePublicUrl(objectKey: string): string {
        if (this.publicBaseUrl) {
            const cleanBase = this.publicBaseUrl.replace(/\/$/, '');
            const cleanKey = objectKey.replace(/^\//, '');
            return `${cleanBase}/${cleanKey}`;
        }
        return `/uploads/${objectKey.replace(/\//g, '_')}`;
    }

    // ========================================================================
    // VALIDATION
    // ========================================================================
    public validateFile(buffer: Buffer, originalname: string, mimetype: string): void {
        if (!buffer || buffer.length === 0) {
            throw new BadRequestError('Empty file buffer provided');
        }

        if (buffer.length > MAX_FILE_SIZE_BYTES) {
            throw new BadRequestError(
                `File size (${(buffer.length / (1024 * 1024)).toFixed(2)} MB) exceeds maximum allowed size of 20 MB`
            );
        }

        if (!ALLOWED_MIME_TYPES.has(mimetype)) {
            throw new BadRequestError(
                `Unsupported MIME type "${mimetype}". Allowed types: JPEG, PNG, WebP, AVIF`
            );
        }

        const ext = path.extname(originalname).toLowerCase();
        if (!ALLOWED_EXTENSIONS.has(ext)) {
            throw new BadRequestError(
                `Unsupported file extension "${ext}". Allowed extensions: .jpg, .jpeg, .png, .webp, .avif`
            );
        }

        if (!verifyFileSignature(buffer, mimetype)) {
            throw new BadRequestError(
                'File signature verification failed. The file contents do not match the declared image format.'
            );
        }
    }

    // ========================================================================
    // DIRECT BUFFER UPLOAD
    // ========================================================================
    public async uploadBuffer(
        buffer: Buffer,
        originalname: string,
        mimetype: string,
        category: 'products' | 'categories' | 'banners' | 'general' = 'products',
        identifier = 'default',
        explicitKey?: string
    ): Promise<R2UploadResult> {
        this.validateFile(buffer, originalname, mimetype);
        const objectKey = explicitKey
            ? explicitKey.replace(/^\/+/, '').replace(/\.\./g, '')
            : this.generateObjectKey(category, identifier, originalname);

        if (this.isR2Live() && this.s3Client) {
            try {
                const command = new PutObjectCommand({
                    Bucket: this.bucket,
                    Key: objectKey,
                    Body: buffer,
                    ContentType: mimetype,
                    CacheControl: 'public, max-age=31536000, immutable',
                });
                const res = await this.s3Client.send(command);
                const publicUrl = this.resolvePublicUrl(objectKey);

                return {
                    objectKey,
                    publicUrl,
                    provider: 'cloudflare-r2',
                    sizeBytes: buffer.length,
                    mimeType: mimetype,
                    etag: res.ETag,
                };
            } catch (err: unknown) {
                console.error('[R2MediaService] S3 direct upload failed, falling back to local:', err);
            }
        }

        // Local fallback (development / offline)
        return this.saveToLocalFallback(buffer, objectKey, mimetype);
    }

    // ========================================================================
    // PRESIGNED UPLOAD URL GENERATION
    // ========================================================================
    public async generatePresignedUploadUrl(
        category: 'products' | 'categories' | 'banners' | 'general',
        identifier: string,
        originalname: string,
        mimetype: string
    ): Promise<PresignedUploadResponse> {
        if (!ALLOWED_MIME_TYPES.has(mimetype)) {
            throw new BadRequestError(
                `Unsupported MIME type "${mimetype}". Allowed types: JPEG, PNG, WebP, AVIF`
            );
        }

        const ext = path.extname(originalname).toLowerCase();
        if (!ALLOWED_EXTENSIONS.has(ext)) {
            throw new BadRequestError(
                `Unsupported file extension "${ext}". Allowed extensions: .jpg, .jpeg, .png, .webp, .avif`
            );
        }

        const objectKey = this.generateObjectKey(category, identifier, originalname);
        const publicUrl = this.resolvePublicUrl(objectKey);

        if (this.isR2Live() && this.s3Client) {
            try {
                const command = new PutObjectCommand({
                    Bucket: this.bucket,
                    Key: objectKey,
                    ContentType: mimetype,
                    CacheControl: 'public, max-age=31536000, immutable',
                });

                const uploadUrl = await getSignedUrl(this.s3Client, command, {
                    expiresIn: PRESIGNED_URL_EXPIRES_IN_SECONDS,
                });

                return {
                    uploadUrl,
                    objectKey,
                    publicUrl,
                    expiresIn: PRESIGNED_URL_EXPIRES_IN_SECONDS,
                    requiredHeaders: {
                        'Content-Type': mimetype,
                    },
                    provider: 'cloudflare-r2',
                };
            } catch (err: unknown) {
                console.error('[R2MediaService] Failed to sign upload URL, falling back to proxied:', err);
            }
        }

        // Local fallback: use backend proxied upload endpoint
        return {
            uploadUrl: `/api/v1/admin/media/upload-direct?objectKey=${encodeURIComponent(objectKey)}`,
            objectKey,
            publicUrl,
            expiresIn: PRESIGNED_URL_EXPIRES_IN_SECONDS,
            requiredHeaders: {
                'Content-Type': mimetype,
            },
            provider: 'local-fallback',
        };
    }

    // ========================================================================
    // OBJECT VERIFICATION (HeadObject)
    // ========================================================================
    public async verifyObject(objectKey: string): Promise<{
        exists: boolean;
        sizeBytes?: number;
        mimeType?: string;
        etag?: string;
    }> {
        if (this.isR2Live() && this.s3Client) {
            try {
                const command = new HeadObjectCommand({
                    Bucket: this.bucket,
                    Key: objectKey,
                });
                const res: HeadObjectCommandOutput = await this.s3Client.send(command);
                return {
                    exists: true,
                    sizeBytes: res.ContentLength,
                    mimeType: res.ContentType,
                    etag: res.ETag,
                };
            } catch (err: unknown) {
                const statusCode = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
                if (statusCode === 404 || (err as { name?: string }).name === 'NotFound') {
                    return { exists: false };
                }
                console.error('[R2MediaService] HeadObject check error:', err);
                return { exists: false };
            }
        }

        // Check local storage
        const localPath = this.getLocalFilePath(objectKey);
        if (fs.existsSync(localPath)) {
            const stats = fs.statSync(localPath);
            return {
                exists: true,
                sizeBytes: stats.size,
            };
        }
        return { exists: false };
    }

    // ========================================================================
    // OBJECT DELETION
    // ========================================================================
    public async deleteObject(objectKey: string): Promise<boolean> {
        if (!objectKey) return false;

        let deletedFromR2 = false;
        if (this.isR2Live() && this.s3Client) {
            try {
                const command = new DeleteObjectCommand({
                    Bucket: this.bucket,
                    Key: objectKey,
                });
                await this.s3Client.send(command);
                deletedFromR2 = true;
            } catch (err: unknown) {
                console.warn('[R2MediaService] DeleteObject from R2 failed:', err);
            }
        }

        // Also clean up local file if present
        const localPath = this.getLocalFilePath(objectKey);
        if (fs.existsSync(localPath)) {
            try {
                fs.unlinkSync(localPath);
            } catch {}
        }

        return deletedFromR2;
    }

    public extractObjectKeyFromUrl(url: string): string | null {
        if (!url) return null;
        try {
            // Check if it's a relative /uploads/ path
            if (url.startsWith('/uploads/')) {
                return url.replace('/uploads/', '').replace(/^[\\/]/, '');
            }

            // Check if it's an absolute URL
            const parsed = new URL(url);
            const pathname = parsed.pathname.replace(/^\//, '');

            // If path contains bucket prefix, strip it
            if (pathname.startsWith(`${this.bucket}/`)) {
                return pathname.replace(`${this.bucket}/`, '');
            }

            return pathname;
        } catch {
            // Not a full URL, might already be an object key
            if (url.startsWith('products/') || url.startsWith('categories/') || url.startsWith('banners/')) {
                return url;
            }
            return null;
        }
    }

    // ========================================================================
    // LOCAL FALLBACK STORAGE HELPERS
    // ========================================================================
    private getUploadsDir(): string {
        const rootUploads = path.resolve(process.cwd(), 'uploads');
        if (!fs.existsSync(rootUploads)) {
            fs.mkdirSync(rootUploads, { recursive: true });
        }
        return rootUploads;
    }

    private getLocalFilePath(objectKey: string): string {
        const safeFileName = objectKey.replace(/\//g, '_');
        return path.join(this.getUploadsDir(), safeFileName);
    }

    public saveToLocalFallback(
        buffer: Buffer,
        objectKey: string,
        mimetype: string
    ): R2UploadResult {
        const dest = this.getLocalFilePath(objectKey);
        fs.writeFileSync(dest, buffer);
        const publicUrl = `/uploads/${path.basename(dest)}`;

        return {
            objectKey,
            publicUrl,
            provider: 'local-fallback',
            sizeBytes: buffer.length,
            mimeType: mimetype,
        };
    }
}

export const r2MediaService = new R2MediaService();
