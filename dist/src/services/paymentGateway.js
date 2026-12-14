"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.isRazorpayTestKey = isRazorpayTestKey;
exports.isRazorpayConfigured = isRazorpayConfigured;
exports.getPaymentConfigurationStatus = getPaymentConfigurationStatus;
exports.createRazorpayOrder = createRazorpayOrder;
exports.fetchRazorpayPayment = fetchRazorpayPayment;
exports.createRazorpayRefund = createRazorpayRefund;
exports.fetchRazorpayRefund = fetchRazorpayRefund;
exports.verifyRazorpaySignature = verifyRazorpaySignature;
exports.verifyRazorpayWebhookSignature = verifyRazorpayWebhookSignature;
const crypto_1 = __importDefault(require("crypto"));
const env_1 = require("../config/env");
const errors_1 = require("../utils/errors");
function isRazorpayTestKey(keyId) {
    return keyId.startsWith('rzp_test_');
}
function isRazorpayConfigured() {
    if (!env_1.env.RAZORPAY_KEY_ID ||
        !env_1.env.RAZORPAY_KEY_SECRET ||
        env_1.env.RAZORPAY_KEY_ID.includes('placeholder') ||
        env_1.env.RAZORPAY_KEY_SECRET.includes('replace_with')) {
        return false;
    }
    // Enforce Test Mode when RAZORPAY_MODE=test: never allow Live keys
    if (env_1.env.RAZORPAY_MODE === 'test' && !isRazorpayTestKey(env_1.env.RAZORPAY_KEY_ID)) {
        return false;
    }
    return true;
}
function getPaymentConfigurationStatus() {
    const available = isRazorpayConfigured();
    const isLiveKeyBlocked = env_1.env.RAZORPAY_MODE === 'test' &&
        Boolean(env_1.env.RAZORPAY_KEY_ID) &&
        !isRazorpayTestKey(env_1.env.RAZORPAY_KEY_ID);
    return {
        onlinePaymentsAvailable: available,
        provider: 'razorpay',
        mode: env_1.env.RAZORPAY_MODE,
        isTestMode: env_1.env.RAZORPAY_MODE === 'test',
        message: isLiveKeyBlocked
            ? 'Live Razorpay key blocked because RAZORPAY_MODE=test is enforced.'
            : available
                ? `Online payment is configured (${env_1.env.RAZORPAY_MODE.toUpperCase()} mode).`
                : 'Online payment is not configured yet.',
    };
}
function getRazorpayAuthHeader() {
    return `Basic ${Buffer.from(`${env_1.env.RAZORPAY_KEY_ID}:${env_1.env.RAZORPAY_KEY_SECRET}`).toString('base64')}`;
}
async function createRazorpayOrder(orderNumber, amountInr) {
    const amountPaise = Math.round(amountInr * 100);
    if (!isRazorpayConfigured()) {
        throw new errors_1.AppError('Razorpay TEST credentials are not configured in backend/.env. Set RAZORPAY_KEY_ID (rzp_test_...) and RAZORPAY_KEY_SECRET.', 503, 'PAYMENT_GATEWAY_NOT_CONFIGURED');
    }
    const response = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: {
            Authorization: getRazorpayAuthHeader(),
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            amount: amountPaise,
            currency: 'INR',
            receipt: orderNumber,
        }),
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new errors_1.AppError(`Razorpay order creation failed: ${errText}`, 502, 'PAYMENT_GATEWAY_ERROR');
    }
    const data = (await response.json());
    return {
        provider: 'razorpay',
        gatewayOrderId: data.id,
        amountPaise: data.amount,
        currency: 'INR',
        keyId: env_1.env.RAZORPAY_KEY_ID,
        isConfigured: true,
        mode: env_1.env.RAZORPAY_MODE,
    };
}
async function fetchRazorpayPayment(paymentId) {
    if (!isRazorpayConfigured()) {
        throw new errors_1.AppError('Razorpay credentials are not configured.', 503, 'PAYMENT_GATEWAY_NOT_CONFIGURED');
    }
    const response = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
        method: 'GET',
        headers: { Authorization: getRazorpayAuthHeader() },
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new errors_1.AppError(`Failed to verify payment with Razorpay API: ${errText}`, 502, 'PAYMENT_GATEWAY_ERROR');
    }
    return (await response.json());
}
async function createRazorpayRefund(razorpayPaymentId, amountPaise, options) {
    if (!isRazorpayConfigured()) {
        throw new errors_1.AppError('Razorpay credentials are not configured.', 503, 'PAYMENT_GATEWAY_NOT_CONFIGURED');
    }
    const response = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(razorpayPaymentId)}/refund`, {
        method: 'POST',
        headers: {
            Authorization: getRazorpayAuthHeader(),
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            amount: amountPaise,
            ...(options?.notes ? { notes: options.notes } : {}),
        }),
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new errors_1.AppError(`Razorpay refund request failed: ${errText}`, 502, 'PAYMENT_GATEWAY_ERROR');
    }
    return (await response.json());
}
async function fetchRazorpayRefund(razorpayRefundId) {
    if (!isRazorpayConfigured()) {
        throw new errors_1.AppError('Razorpay credentials are not configured.', 503, 'PAYMENT_GATEWAY_NOT_CONFIGURED');
    }
    const response = await fetch(`https://api.razorpay.com/v1/refunds/${encodeURIComponent(razorpayRefundId)}`, {
        method: 'GET',
        headers: { Authorization: getRazorpayAuthHeader() },
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new errors_1.AppError(`Failed to fetch refund status from Razorpay: ${errText}`, 502, 'PAYMENT_GATEWAY_ERROR');
    }
    return (await response.json());
}
function verifyRazorpaySignature(razorpayOrderId, razorpayPaymentId, razorpaySignature, secretOverride) {
    const secret = secretOverride ?? env_1.env.RAZORPAY_KEY_SECRET;
    if (!secret || !razorpaySignature || secret.includes('replace_with'))
        return false;
    const expected = crypto_1.default
        .createHmac('sha256', secret)
        .update(`${razorpayOrderId}|${razorpayPaymentId}`)
        .digest('hex');
    const bufA = Buffer.from(expected);
    const bufB = Buffer.from(razorpaySignature.trim());
    if (bufA.length !== bufB.length)
        return false;
    return crypto_1.default.timingSafeEqual(bufA, bufB);
}
function verifyRazorpayWebhookSignature(rawBody, webhookSignature, secretOverride) {
    const secret = secretOverride ?? env_1.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret || !webhookSignature || secret.includes('replace_with'))
        return false;
    const expected = crypto_1.default.createHmac('sha256', secret).update(rawBody).digest('hex');
    const bufA = Buffer.from(expected);
    const bufB = Buffer.from(webhookSignature.trim());
    if (bufA.length !== bufB.length)
        return false;
    return crypto_1.default.timingSafeEqual(bufA, bufB);
}
