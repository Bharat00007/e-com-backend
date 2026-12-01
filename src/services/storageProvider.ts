import { r2MediaService, R2UploadResult } from './r2MediaService';
import { BadRequestError } from '../utils/errors';

export interface UploadedImageResult {
    url: string;
    objectKey?: string;
    provider: string;
    sizeBytes: number;
    mimeType: string;
}

export function validateImageUpload(file: Express.Multer.File | undefined): Express.Multer.File {
    if (!file) throw new BadRequestError('No image file provided');
    r2MediaService.validateFile(file.buffer, file.originalname, file.mimetype);
    return file;
}

export async function storeProductImage(
    file: Express.Multer.File,
    identifier = 'product'
): Promise<UploadedImageResult> {
    validateImageUpload(file);
    const result: R2UploadResult = await r2MediaService.uploadBuffer(
        file.buffer,
        file.originalname,
        file.mimetype,
        'products',
        identifier
    );

    return {
        url: result.publicUrl,
        objectKey: result.objectKey,
        provider: result.provider,
        sizeBytes: result.sizeBytes,
        mimeType: result.mimeType,
    };
}
