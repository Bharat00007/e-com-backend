import crypto from 'crypto';
import { env } from '../config/env';
import { AppError } from '../utils/errors';

export interface GatewayOrderResult {
  provider: 'razorpay';
  gatewayOrderId: string;
  amountPaise: number;
  currency: 'INR';
  keyId: string;
  isConfigured: boolean;
  mode: 'test' | 'live';
}

export interface RazorpayPaymentEntity {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
  method?: string;
  error_code?: string | null;
  error_description?: string | null;
  error_reason?: string | null;
}

export function isRazorpayTestKey(keyId: string): boolean {
  return keyId.startsWith('rzp_test_');
}

export function isRazorpayConfigured(): boolean {
  if (
    !env.RAZORPAY_KEY_ID ||
    !env.RAZORPAY_KEY_SECRET ||
    env.RAZORPAY_KEY_ID.includes('placeholder') ||
    env.RAZORPAY_KEY_SECRET.includes('replace_with')
  ) {
    return false;
  }
  // Enforce Test Mode when RAZORPAY_MODE=test: never allow Live keys
  if (env.RAZORPAY_MODE === 'test' && !isRazorpayTestKey(env.RAZORPAY_KEY_ID)) {
    return false;
  }
  return true;
}

export function getPaymentConfigurationStatus() {
  const available = isRazorpayConfigured();
  const isLiveKeyBlocked =
    env.RAZORPAY_MODE === 'test' &&
    Boolean(env.RAZORPAY_KEY_ID) &&
    !isRazorpayTestKey(env.RAZORPAY_KEY_ID);

  return {
    onlinePaymentsAvailable: available,
    provider: 'razorpay' as const,
    mode: env.RAZORPAY_MODE,
    isTestMode: env.RAZORPAY_MODE === 'test',
    message: isLiveKeyBlocked
      ? 'Live Razorpay key blocked because RAZORPAY_MODE=test is enforced.'
      : available
        ? `Online payment is configured (${env.RAZORPAY_MODE.toUpperCase()} mode).`
        : 'Online payment is not configured yet.',
  };
}

function getRazorpayAuthHeader(): string {
  return `Basic ${Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64')}`;
}

export async function createRazorpayOrder(
  orderNumber: string,
  amountInr: number
): Promise<GatewayOrderResult> {
  const amountPaise = Math.round(amountInr * 100);

  if (!isRazorpayConfigured()) {
    throw new AppError(
      'Razorpay TEST credentials are not configured in backend/.env. Set RAZORPAY_KEY_ID (rzp_test_...) and RAZORPAY_KEY_SECRET.',
      503,
      'PAYMENT_GATEWAY_NOT_CONFIGURED'
    );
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
    throw new AppError(`Razorpay order creation failed: ${errText}`, 502, 'PAYMENT_GATEWAY_ERROR');
  }

  const data = (await response.json()) as { id: string; amount: number };
  return {
    provider: 'razorpay',
    gatewayOrderId: data.id,
    amountPaise: data.amount,
    currency: 'INR',
    keyId: env.RAZORPAY_KEY_ID,
    isConfigured: true,
    mode: env.RAZORPAY_MODE,
  };
}

export async function fetchRazorpayPayment(paymentId: string): Promise<RazorpayPaymentEntity> {
  if (!isRazorpayConfigured()) {
    throw new AppError('Razorpay credentials are not configured.', 503, 'PAYMENT_GATEWAY_NOT_CONFIGURED');
  }

  const response = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
    method: 'GET',
    headers: { Authorization: getRazorpayAuthHeader() },
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new AppError(`Failed to verify payment with Razorpay API: ${errText}`, 502, 'PAYMENT_GATEWAY_ERROR');
  }

  return (await response.json()) as RazorpayPaymentEntity;
}

export interface RazorpayRefundEntity {
  id: string;
  payment_id: string;
  amount: number;
  currency: string;
  status: 'pending' | 'processed' | 'failed';
  receipt?: string | null;
  created_at?: number;
}

export async function createRazorpayRefund(
  razorpayPaymentId: string,
  amountPaise: number,
  options?: { receipt?: string; notes?: Record<string, string> }
): Promise<RazorpayRefundEntity> {
  if (!isRazorpayConfigured()) {
    throw new AppError('Razorpay credentials are not configured.', 503, 'PAYMENT_GATEWAY_NOT_CONFIGURED');
  }

  const response = await fetch(
    `https://api.razorpay.com/v1/payments/${encodeURIComponent(razorpayPaymentId)}/refund`,
    {
      method: 'POST',
      headers: {
        Authorization: getRazorpayAuthHeader(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: amountPaise,
        ...(options?.notes ? { notes: options.notes } : {}),
      }),
    }
  );

  if (!response.ok) {
    const errText = await response.text();
    throw new AppError(`Razorpay refund request failed: ${errText}`, 502, 'PAYMENT_GATEWAY_ERROR');
  }

  return (await response.json()) as RazorpayRefundEntity;
}

export async function fetchRazorpayRefund(razorpayRefundId: string): Promise<RazorpayRefundEntity> {
  if (!isRazorpayConfigured()) {
    throw new AppError('Razorpay credentials are not configured.', 503, 'PAYMENT_GATEWAY_NOT_CONFIGURED');
  }

  const response = await fetch(
    `https://api.razorpay.com/v1/refunds/${encodeURIComponent(razorpayRefundId)}`,
    {
      method: 'GET',
      headers: { Authorization: getRazorpayAuthHeader() },
    }
  );

  if (!response.ok) {
    const errText = await response.text();
    throw new AppError(`Failed to fetch refund status from Razorpay: ${errText}`, 502, 'PAYMENT_GATEWAY_ERROR');
  }

  return (await response.json()) as RazorpayRefundEntity;
}

export function verifyRazorpaySignature(
  razorpayOrderId: string,
  razorpayPaymentId: string,
  razorpaySignature: string,
  secretOverride?: string
): boolean {
  const secret = secretOverride ?? env.RAZORPAY_KEY_SECRET;
  if (!secret || !razorpaySignature || secret.includes('replace_with')) return false;

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');

  const bufA = Buffer.from(expected);
  const bufB = Buffer.from(razorpaySignature.trim());
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyRazorpayWebhookSignature(
  rawBody: string | Buffer,
  webhookSignature: string,
  secretOverride?: string
): boolean {
  const secret = secretOverride ?? env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || !webhookSignature || secret.includes('replace_with')) return false;

  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const bufA = Buffer.from(expected);
  const bufB = Buffer.from(webhookSignature.trim());
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
