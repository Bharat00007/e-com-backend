"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.r2MediaService = exports.PRESIGNED_URL_EXPIRES_IN_SECONDS = exports.MAX_FILE_SIZE_BYTES = exports.ALLOWED_EXTENSIONS = exports.ALLOWED_MIME_TYPES = void 0;
exports.verifyFileSignature = verifyFileSignature;
const path_1 = __importDefault(require("path"));
const fs_1 = __importDefault(require("fs"));
const crypto_1 = __importDefault(require("crypto"));
const client_s3_1 = require("@aws-sdk/client-s3");
const s3_request_presigner_1 = require("@aws-sdk/s3-request-presigner");
const env_1 = require("../config/env");
const errors_1 = require("../utils/errors");
// ============================================================================
// CONSTANTS & SECURITY LIMITS
// ============================================================================
exports.ALLOWED_MIME_TYPES = new Set([
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/avif',
]);
exports.ALLOWED_EXTENSIONS = new Set([
    '.jpg',
    '.jpeg',
    '.png',
    '.webp',
    '.avif',
]);
exports.MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024; // 20 MB
exports.PRESIGNED_URL_EXPIRES_IN_SECONDS = 300; // 5 minutes
// ============================================================================
// MAGIC BYTE / FILE SIGNATURE VALIDATION (Prevents stored XSS / Polyglot files)
// ============================================================================
function verifyFileSignature(buffer, mimeType) {
    if (buffer.length < 12)
        return false;
    // JPEG: FF D8 FF
    if (mimeType === 'image/jpeg') {
        return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    }
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (mimeType === 'image/png') {
        return (buffer[0] === 0x89 &&
            buffer[1] === 0x50 &&
            buffer[2] === 0x4e &&
            buffer[3] === 0x47 &&
            buffer[4] === 0x0d &&
            buffer[5] === 0x0a &&
            buffer[6] === 0x1a &&
            buffer[7] === 0x0a);
    }
    // WebP: RIFF....WEBP (52 49 46 46 .... 57 45 42 50)
    if (mimeType === 'image/webp') {
        const isRiff = buffer[0] === 0x52 &&
            buffer[1] === 0x49 &&
            buffer[2] === 0x46 &&
            buffer[3] === 0x46;
        const isWebp = buffer[8] === 0x57 &&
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
    s3Client = null;
    bucket;
    endpoint;
    publicBaseUrl;
    isConfigured;
    constructor() {
        const accessKeyId = env_1.env.R2_ACCESS_KEY_ID || env_1.env.S3_ACCESS_KEY_ID || '';
        const secretAccessKey = env_1.env.R2_SECRET_ACCESS_KEY || env_1.env.S3_SECRET_ACCESS_KEY || '';
        this.bucket = env_1.env.R2_BUCKET_NAME || env_1.env.S3_BUCKET || 'sniff-co';
        // Extract account ID or endpoint
        let endpoint = env_1.env.R2_S3_ENDPOINT || env_1.env.S3_ENDPOINT || '';
        const accountId = env_1.env.R2_ACCOUNT_ID || this.extractAccountId(endpoint);
        if (!endpoint && accountId) {
            endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
        }
        this.endpoint = endpoint;
        // Public delivery URL (custom domain or r2.dev public bucket or fallback)
        this.publicBaseUrl =
            env_1.env.R2_PUBLIC_BASE_URL ||
                (this.endpoint && this.bucket
                    ? `${this.endpoint.replace(/\/$/, '')}/${this.bucket}`
                    : '');
        // Determine whether real credentials are present (not empty, not dummy 'your_...')
        this.isConfigured = Boolean(accessKeyId &&
            !accessKeyId.startsWith('your_') &&
            secretAccessKey &&
            !secretAccessKey.startsWith('your_') &&
            this.endpoint &&
            this.bucket);
        if (this.isConfigured) {
            this.s3Client = new client_s3_1.S3Client({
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
    extractAccountId(endpoint) {
        const match = endpoint.match(/https:\/\/([a-f0-9]+)\.r2\.cloudflarestorage\.com/i);
        return match ? match[1] : '';
    }
    isR2Live() {
        return this.isConfigured && this.s3Client !== null;
    }
    getBucketName() {
        return this.bucket;
    }
    getPublicBaseUrl() {
        return this.publicBaseUrl;
    }
    // ========================================================================
    // SANITIZATION & OBJECT KEY GENERATION
    // ========================================================================
    generateObjectKey(category, identifier, originalname) {
        const ext = path_1.default.extname(originalname).toLowerCase();
        const safeExt = exports.ALLOWED_EXTENSIONS.has(ext) ? ext : '.jpg';
        const safeIdentifier = identifier
            .toLowerCase()
            .replace(/[^a-z0-9_-]/g, '-')
            .replace(/-+/g, '-')
            .slice(0, 60);
        const timestamp = Date.now();
        const randomHex = crypto_1.default.randomBytes(4).toString('hex');
        return `${category}/${safeIdentifier}/${timestamp}-${randomHex}${safeExt}`;
    }
    resolvePublicUrl(objectKey) {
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
    validateFile(buffer, originalname, mimetype) {
        if (!buffer || buffer.length === 0) {
            throw new errors_1.BadRequestError('Empty file buffer provided');
        }
        if (buffer.length > exports.MAX_FILE_SIZE_BYTES) {
            throw new errors_1.BadRequestError(`File size (${(buffer.length / (1024 * 1024)).toFixed(2)} MB) exceeds maximum allowed size of 20 MB`);
        }
        if (!exports.ALLOWED_MIME_TYPES.has(mimetype)) {
            throw new errors_1.BadRequestError(`Unsupported MIME type "${mimetype}". Allowed types: JPEG, PNG, WebP, AVIF`);
        }
        const ext = path_1.default.extname(originalname).toLowerCase();
        if (!exports.ALLOWED_EXTENSIONS.has(ext)) {
            throw new errors_1.BadRequestError(`Unsupported file extension "${ext}". Allowed extensions: .jpg, .jpeg, .png, .webp, .avif`);
        }
        if (!verifyFileSignature(buffer, mimetype)) {
            throw new errors_1.BadRequestError('File signature verification failed. The file contents do not match the declared image format.');
        }
    }
    // ========================================================================
    // DIRECT BUFFER UPLOAD
    // ========================================================================
    async uploadBuffer(buffer, originalname, mimetype, category = 'products', identifier = 'default', explicitKey) {
        this.validateFile(buffer, originalname, mimetype);
        const objectKey = explicitKey
            ? explicitKey.replace(/^\/+/, '').replace(/\.\./g, '')
            : this.generateObjectKey(category, identifier, originalname);
        if (this.isR2Live() && this.s3Client) {
            try {
                const command = new client_s3_1.PutObjectCommand({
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
            }
            catch (err) {
                console.error('[R2MediaService] S3 direct upload failed, falling back to local:', err);
            }
        }
        // Local fallback (development / offline)
        return this.saveToLocalFallback(buffer, objectKey, mimetype);
    }
    // ========================================================================
    // PRESIGNED UPLOAD URL GENERATION
    // ========================================================================
    async generatePresignedUploadUrl(category, identifier, originalname, mimetype) {
        if (!exports.ALLOWED_MIME_TYPES.has(mimetype)) {
            throw new errors_1.BadRequestError(`Unsupported MIME type "${mimetype}". Allowed types: JPEG, PNG, WebP, AVIF`);
        }
        const ext = path_1.default.extname(originalname).toLowerCase();
        if (!exports.ALLOWED_EXTENSIONS.has(ext)) {
            throw new errors_1.BadRequestError(`Unsupported file extension "${ext}". Allowed extensions: .jpg, .jpeg, .png, .webp, .avif`);
        }
        const objectKey = this.generateObjectKey(category, identifier, originalname);
        const publicUrl = this.resolvePublicUrl(objectKey);
        if (this.isR2Live() && this.s3Client) {
            try {
                const command = new client_s3_1.PutObjectCommand({
                    Bucket: this.bucket,
                    Key: objectKey,
                    ContentType: mimetype,
                    CacheControl: 'public, max-age=31536000, immutable',
                });
                const uploadUrl = await (0, s3_request_presigner_1.getSignedUrl)(this.s3Client, command, {
                    expiresIn: exports.PRESIGNED_URL_EXPIRES_IN_SECONDS,
                });
                return {
                    uploadUrl,
                    objectKey,
                    publicUrl,
                    expiresIn: exports.PRESIGNED_URL_EXPIRES_IN_SECONDS,
                    requiredHeaders: {
                        'Content-Type': mimetype,
                    },
                    provider: 'cloudflare-r2',
                };
            }
            catch (err) {
                console.error('[R2MediaService] Failed to sign upload URL, falling back to proxied:', err);
            }
        }
        // Local fallback: use backend proxied upload endpoint
        return {
            uploadUrl: `/api/v1/admin/media/upload-direct?objectKey=${encodeURIComponent(objectKey)}`,
            objectKey,
            publicUrl,
            expiresIn: exports.PRESIGNED_URL_EXPIRES_IN_SECONDS,
            requiredHeaders: {
                'Content-Type': mimetype,
            },
            provider: 'local-fallback',
        };
    }
    // ========================================================================
    // OBJECT VERIFICATION (HeadObject)
    // ========================================================================
    async verifyObject(objectKey) {
        if (this.isR2Live() && this.s3Client) {
            try {
                const command = new client_s3_1.HeadObjectCommand({
                    Bucket: this.bucket,
                    Key: objectKey,
                });
                const res = await this.s3Client.send(command);
                return {
                    exists: true,
                    sizeBytes: res.ContentLength,
                    mimeType: res.ContentType,
                    etag: res.ETag,
                };
            }
            catch (err) {
                const statusCode = err?.$metadata?.httpStatusCode;
                if (statusCode === 404 || err.name === 'NotFound') {
                    return { exists: false };
                }
                console.error('[R2MediaService] HeadObject check error:', err);
                return { exists: false };
            }
        }
        // Check local storage
        const localPath = this.getLocalFilePath(objectKey);
        if (fs_1.default.existsSync(localPath)) {
            const stats = fs_1.default.statSync(localPath);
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
    async deleteObject(objectKey) {
        if (!objectKey)
            return false;
        let deletedFromR2 = false;
        if (this.isR2Live() && this.s3Client) {
            try {
                const command = new client_s3_1.DeleteObjectCommand({
                    Bucket: this.bucket,
                    Key: objectKey,
                });
                await this.s3Client.send(command);
                deletedFromR2 = true;
            }
            catch (err) {
                console.warn('[R2MediaService] DeleteObject from R2 failed:', err);
            }
        }
        // Also clean up local file if present
        const localPath = this.getLocalFilePath(objectKey);
        if (fs_1.default.existsSync(localPath)) {
            try {
                fs_1.default.unlinkSync(localPath);
            }
            catch { }
        }
        return deletedFromR2;
    }
    extractObjectKeyFromUrl(url) {
        if (!url)
            return null;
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
        }
        catch {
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
    getUploadsDir() {
        const rootUploads = path_1.default.resolve(process.cwd(), 'uploads');
        if (!fs_1.default.existsSync(rootUploads)) {
            fs_1.default.mkdirSync(rootUploads, { recursive: true });
        }
        return rootUploads;
    }
    getLocalFilePath(objectKey) {
        const safeFileName = objectKey.replace(/\//g, '_');
        return path_1.default.join(this.getUploadsDir(), safeFileName);
    }
    saveToLocalFallback(buffer, objectKey, mimetype) {
        const dest = this.getLocalFilePath(objectKey);
        fs_1.default.writeFileSync(dest, buffer);
        const publicUrl = `/uploads/${path_1.default.basename(dest)}`;
        return {
            objectKey,
            publicUrl,
            provider: 'local-fallback',
            sizeBytes: buffer.length,
            mimeType: mimetype,
        };
    }
}
exports.r2MediaService = new R2MediaService();
