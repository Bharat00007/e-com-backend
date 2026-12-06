"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.EkartApiError = void 0;
exports.isEkartConfigured = isEkartConfigured;
exports.getEkartConfigStatus = getEkartConfigStatus;
exports.buildEkartTrackingUrl = buildEkartTrackingUrl;
exports.resetEkartTokenCache = resetEkartTokenCache;
exports.getEkartAccessToken = getEkartAccessToken;
exports.testEkartConnection = testEkartConnection;
exports.checkEkartPincodeServiceability = checkEkartPincodeServiceability;
exports.getEkartAddresses = getEkartAddresses;
exports.createEkartShipment = createEkartShipment;
exports.setEkartDispatchDate = setEkartDispatchDate;
exports.cancelEkartShipment = cancelEkartShipment;
exports.downloadEkartLabel = downloadEkartLabel;
exports.generateEkartManifest = generateEkartManifest;
exports.trackEkartShipment = trackEkartShipment;
exports.submitEkartNdrAction = submitEkartNdrAction;
exports.listEkartWebhooks = listEkartWebhooks;
exports.registerEkartWebhook = registerEkartWebhook;
exports.verifyEkartWebhookSignature = verifyEkartWebhookSignature;
exports.mapEkartStatusToShipmentStatus = mapEkartStatusToShipmentStatus;
exports.mapShipmentStatusToOrderStatus = mapShipmentStatusToOrderStatus;
const crypto_1 = __importDefault(require("crypto"));
const env_1 = require("../config/env");
const errors_1 = require("../utils/errors");
class EkartApiError extends errors_1.AppError {
    responseBody;
    constructor(message, statusCode = 502, responseBody) {
        super(message, statusCode, 'EKART_API_ERROR');
        this.name = 'EkartApiError';
        this.responseBody = responseBody;
    }
}
exports.EkartApiError = EkartApiError;
let cachedToken = null;
const DEFAULT_TIMEOUT_MS = 15000;
function isEkartConfigured() {
    return Boolean(env_1.env.EKART_CLIENT_ID &&
        env_1.env.EKART_USERNAME &&
        env_1.env.EKART_PASSWORD &&
        !env_1.env.EKART_CLIENT_ID.includes('replace_with') &&
        !env_1.env.EKART_PASSWORD.includes('replace_with'));
}
function getEkartConfigStatus() {
    return {
        configured: isEkartConfigured(),
        baseUrl: env_1.env.EKART_BASE_URL,
        clientIdSet: Boolean(env_1.env.EKART_CLIENT_ID),
        pickupAlias: env_1.env.EKART_PICKUP_ALIAS,
        sellerName: env_1.env.EKART_SELLER_NAME,
        hasWebhookSecret: Boolean(env_1.env.EKART_WEBHOOK_SECRET),
    };
}
function buildEkartTrackingUrl(trackingId) {
    if (!trackingId || !trackingId.trim())
        return null;
    const base = env_1.env.EKART_BASE_URL.replace(/\/+$/, '');
    return `${base}/track/${encodeURIComponent(trackingId.trim())}`;
}
function resetEkartTokenCache() {
    cachedToken = null;
}
async function fetchWithTimeout(url, init, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    }
    catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
            throw new EkartApiError(`Ekart API request timed out after ${timeoutMs}ms`, 504);
        }
        throw new EkartApiError(`Ekart API network error: ${err instanceof Error ? err.message : 'Unknown error'}`, 502);
    }
    finally {
        clearTimeout(timer);
    }
}
async function getEkartAccessToken(forceRefresh = false) {
    if (!isEkartConfigured()) {
        throw new EkartApiError('Ekart credentials are not configured. Set EKART_CLIENT_ID, EKART_USERNAME, and EKART_PASSWORD in backend environment variables.', 400);
    }
    const now = Date.now();
    // Reuse token if still valid for at least 5 minutes
    if (!forceRefresh && cachedToken && cachedToken.expiresAtMs - now > 5 * 60 * 1000) {
        return cachedToken.accessToken;
    }
    const base = env_1.env.EKART_BASE_URL.replace(/\/+$/, '');
    const url = `${base}/integrations/v2/auth/token/${encodeURIComponent(env_1.env.EKART_CLIENT_ID)}`;
    const res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
            username: env_1.env.EKART_USERNAME,
            password: env_1.env.EKART_PASSWORD,
        }),
    });
    const data = (await res.json().catch(() => null));
    if (!res.ok || !data?.access_token) {
        throw new EkartApiError(data?.message || data?.error || `Ekart authentication failed with HTTP ${res.status}`, res.status || 401, data);
    }
    const expiresInSec = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 86400;
    cachedToken = {
        accessToken: data.access_token,
        expiresAtMs: now + expiresInSec * 1000,
    };
    return cachedToken.accessToken;
}
async function ekartJsonRequest(path, options) {
    const base = env_1.env.EKART_BASE_URL.replace(/\/+$/, '');
    const url = `${base}${path}`;
    const requiresAuth = options.requiresAuth !== false;
    const maxAttempts = options.retryOnTransient ? 2 : 1;
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const headers = {
            Accept: 'application/json',
        };
        if (options.body !== undefined) {
            headers['Content-Type'] = 'application/json';
        }
        if (requiresAuth) {
            const token = await getEkartAccessToken(false);
            headers['Authorization'] = `Bearer ${token}`;
        }
        let res = await fetchWithTimeout(url, {
            method: options.method,
            headers,
            body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        });
        // If token expired prematurely, refresh once and retry
        if (res.status === 401 && requiresAuth) {
            const freshToken = await getEkartAccessToken(true);
            headers['Authorization'] = `Bearer ${freshToken}`;
            res = await fetchWithTimeout(url, {
                method: options.method,
                headers,
                body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
            });
        }
        const parsed = await res.json().catch(() => null);
        if (res.ok) {
            return parsed;
        }
        const p = parsed;
        const message = (p?.description && p?.message && p.description !== p.message
            ? `${p.description} (${p.message})`
            : p?.description || p?.message || p?.remark || p?.error) ||
            `Ekart API error (${res.status})`;
        lastError = new EkartApiError(message, res.status, parsed);
        if (res.status < 500 || attempt === maxAttempts) {
            throw lastError;
        }
    }
    throw lastError;
}
async function testEkartConnection() {
    const token = await getEkartAccessToken(true);
    if (!token) {
        return { ok: false, message: 'Failed to obtain Ekart access token' };
    }
    try {
        const addresses = await getEkartAddresses();
        return {
            ok: true,
            message: `Connected to Ekart Elite API (${addresses.length} registered warehouse address${addresses.length === 1 ? '' : 'es'})`,
            addressesCount: addresses.length,
        };
    }
    catch (err) {
        return {
            ok: true,
            message: `Authenticated with Ekart Elite API (token acquired; warehouse list check returned: ${err instanceof Error ? err.message : 'error'})`,
        };
    }
}
async function checkEkartPincodeServiceability(pincode) {
    return ekartJsonRequest(`/api/v2/serviceability/${encodeURIComponent(pincode)}`, { method: 'GET', retryOnTransient: true });
}
async function getEkartAddresses() {
    return ekartJsonRequest('/api/v2/addresses', {
        method: 'GET',
        retryOnTransient: true,
    });
}
async function createEkartShipment(payload) {
    // Never auto-retry PUT /api/v1/package/create to avoid duplicate shipments
    const data = await ekartJsonRequest('/api/v1/package/create', {
        method: 'PUT',
        body: payload,
        retryOnTransient: false,
    });
    if (!data?.status || !data?.tracking_id) {
        throw new EkartApiError(data?.remark || 'Ekart shipment creation did not return a tracking ID', 502, data);
    }
    return data;
}
async function setEkartDispatchDate(trackingIds, dispatchDate) {
    return ekartJsonRequest('/data/shipment/dispatch-date', {
        method: 'POST',
        body: { ids: trackingIds, dispatchDate },
        retryOnTransient: false,
    });
}
async function cancelEkartShipment(trackingId) {
    return ekartJsonRequest(`/api/v1/package/cancel?tracking_id=${encodeURIComponent(trackingId)}`, {
        method: 'DELETE',
        retryOnTransient: false,
    });
}
async function downloadEkartLabel(trackingIds, jsonOnly = false) {
    const base = env_1.env.EKART_BASE_URL.replace(/\/+$/, '');
    const url = `${base}/api/v1/package/label?json_only=${jsonOnly ? 'true' : 'false'}`;
    const token = await getEkartAccessToken(false);
    let res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ ids: trackingIds }),
    });
    if (res.status === 401) {
        const freshToken = await getEkartAccessToken(true);
        res = await fetchWithTimeout(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${freshToken}`,
            },
            body: JSON.stringify({ ids: trackingIds }),
        });
    }
    if (!res.ok) {
        const errJson = await res.json().catch(() => null);
        throw new EkartApiError(errJson?.message || `Failed to download label (${res.status})`, res.status, errJson);
    }
    if (jsonOnly) {
        return { contentType: 'application/json', json: await res.json() };
    }
    const arrBuf = await res.arrayBuffer();
    return {
        contentType: res.headers.get('content-type') || 'application/pdf',
        buffer: Buffer.from(arrBuf),
    };
}
async function generateEkartManifest(trackingIds) {
    return ekartJsonRequest('/data/v2/generate/manifest', {
        method: 'POST',
        body: { ids: trackingIds },
        retryOnTransient: false,
    });
}
async function trackEkartShipment(trackingId) {
    return ekartJsonRequest(`/api/v1/track/${encodeURIComponent(trackingId)}`, {
        method: 'GET',
        requiresAuth: false, // /api/v1/track/{id} is documented with security: []
        retryOnTransient: true,
    });
}
async function submitEkartNdrAction(payload) {
    return ekartJsonRequest('/api/v2/package/ndr', {
        method: 'POST',
        body: payload,
        retryOnTransient: false,
    });
}
async function listEkartWebhooks() {
    return ekartJsonRequest('/api/v2/webhook', {
        method: 'GET',
        retryOnTransient: true,
    });
}
async function registerEkartWebhook(payload) {
    return ekartJsonRequest('/api/v2/webhook', {
        method: 'POST',
        body: { active: true, ...payload },
        retryOnTransient: false,
    });
}
function verifyEkartWebhookSignature(rawBody, signatureHeader) {
    const secret = env_1.env.EKART_WEBHOOK_SECRET;
    if (!secret || !signatureHeader)
        return false;
    const trimmedSig = signatureHeader.trim();
    const safeEqual = (a, b) => {
        const bufA = Buffer.from(a);
        const bufB = Buffer.from(b);
        if (bufA.length !== bufB.length)
            return false;
        return crypto_1.default.timingSafeEqual(bufA, bufB);
    };
    // Support `t=<ts>,v1=<hex>` format if present
    if (trimmedSig.includes('v1=')) {
        const parts = Object.fromEntries(trimmedSig.split(',').map((p) => {
            const idx = p.indexOf('=');
            return idx > 0 ? [p.slice(0, idx).trim(), p.slice(idx + 1).trim()] : [p, ''];
        }));
        if (parts.t && parts.v1) {
            const signedPayload = `${parts.t}.${rawBody}`;
            const expectedTsHex = crypto_1.default.createHmac('sha256', secret).update(signedPayload).digest('hex');
            if (safeEqual(parts.v1.toLowerCase(), expectedTsHex.toLowerCase())) {
                return true;
            }
        }
    }
    const normalizedSig = trimmedSig.replace(/^sha256=/i, '').trim();
    const expectedHex = crypto_1.default.createHmac('sha256', secret).update(rawBody).digest('hex');
    const expectedBase64 = crypto_1.default.createHmac('sha256', secret).update(rawBody).digest('base64');
    return (safeEqual(normalizedSig.toLowerCase(), expectedHex.toLowerCase()) ||
        safeEqual(normalizedSig, expectedBase64));
}
function mapEkartStatusToShipmentStatus(ekartStatus) {
    const s = (ekartStatus || '').trim().toLowerCase();
    switch (s) {
        case 'order placed':
            return 'MANIFESTED';
        case 'pickup scheduled':
        case 'pickup pending':
        case 'out for pickup':
            return 'PICKUP_SCHEDULED';
        case 'picked up':
        case 'in transit':
        case 'shipment delayed':
            return 'IN_TRANSIT';
        case 'out for delivery':
            return 'OUT_FOR_DELIVERY';
        case 'delivered':
            return 'DELIVERED';
        case 'undelivered':
        case 'not picked':
        case 'not serviceable':
        case 'damaged':
        case 'lost':
            return 'NDR';
        case 'rto requested':
        case 'seller rto requested':
        case 'rto in transit':
        case 'rto out for delivery':
        case 'rto shipment delayed':
        case 'rto failed':
            return 'RTO_INITIATED';
        case 'rto delivered':
            return 'RTO_DELIVERED';
        case 'cancelled':
        case 'seller cancelled':
        case 'pickup cancelled':
            return 'CANCELLED';
        default:
            return 'IN_TRANSIT';
    }
}
function mapShipmentStatusToOrderStatus(shipmentStatus) {
    switch (shipmentStatus) {
        case 'IN_TRANSIT':
            return 'SHIPPED';
        case 'OUT_FOR_DELIVERY':
            return 'OUT_FOR_DELIVERY';
        case 'DELIVERED':
            return 'DELIVERED';
        // Keep shipment cancellation separate from order cancellation:
        // cancelling a shipment in Ekart must not overwrite the entire Order status.
        case 'CANCELLED':
        default:
            return null;
    }
}
