"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.validateImageUpload = validateImageUpload;
exports.storeProductImage = storeProductImage;
const r2MediaService_1 = require("./r2MediaService");
const errors_1 = require("../utils/errors");
function validateImageUpload(file) {
    if (!file)
        throw new errors_1.BadRequestError('No image file provided');
    r2MediaService_1.r2MediaService.validateFile(file.buffer, file.originalname, file.mimetype);
    return file;
}
async function storeProductImage(file, identifier = 'product') {
    validateImageUpload(file);
    const result = await r2MediaService_1.r2MediaService.uploadBuffer(file.buffer, file.originalname, file.mimetype, 'products', identifier);
    return {
        url: result.publicUrl,
        objectKey: result.objectKey,
        provider: result.provider,
        sizeBytes: result.sizeBytes,
        mimeType: result.mimeType,
    };
}
