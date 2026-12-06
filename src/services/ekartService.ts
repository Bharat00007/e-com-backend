import crypto from 'crypto';
import { OrderStatus, ShipmentStatus } from '@prisma/client';
import { env } from '../config/env';
import { AppError } from '../utils/errors';

export interface EkartLocationV1 {
  location_type?: 'Office' | 'Home';
  address: string;
  city?: string | null;
  state?: string;
  country: string;
  name: string;
  phone: number;
  pin: number;
}

export interface EkartCreateShipmentPayload {
  seller_name: string;
  seller_address: string;
  seller_gst_tin: string;
  seller_gst_amount?: number;
  consignee_gst_amount: number;
  integrated_gst_amount?: number;
  order_number: string;
  invoice_number: string;
  invoice_date: string;
  consignee_name: string;
  consignee_alternate_phone?: string;
  products_desc: string;
  payment_mode: 'COD' | 'Prepaid' | 'Pickup';
  category_of_goods: string;
  total_amount: number;
  tax_value: number;
  taxable_amount: number;
  commodity_value: string;
  cod_amount: number;
  quantity: number;
  weight: number;
  length: number;
  height: number;
  width: number;
  return_reason: string;
  drop_location: EkartLocationV1;
  pickup_location: EkartLocationV1 | { name: string };
  return_location: EkartLocationV1 | { name: string };
  service: 'SURFACE' | 'EXPRESS';
  preferred_dispatch_date?: string;
  delayed_dispatch?: boolean;
}

export interface EkartCreateShipmentResponse {
  status: boolean;
  remark: string;
  tracking_id: string;
  vendor: string;
  barcodes: {
    wbn: string;
    order: string;
    cod?: string;
  };
}

export interface EkartTrackDetail {
  status: string;
  ctime: number;
  desc: string;
  location?: string;
  ndrStatus?: string;
}

export interface EkartTrackResponse {
  _id: string;
  edd?: number;
  order_number?: string;
  track: {
    status: string;
    ctime: number;
    pickupTime?: number;
    desc: string;
    location?: string;
    ndrStatus?: string;
    attempts?: number;
    ndrActions?: Array<'Re-Attempt' | 'RTO' | 'Edit'>;
    details?: EkartTrackDetail[];
  };
}

export interface EkartServiceabilityV2Response {
  status: boolean;
  pincode: number;
  remark: string;
  details?: {
    cod: boolean;
    max_cod_amount: number;
    forward_pickup: boolean;
    forward_drop: boolean;
    reverse_pickup: boolean;
    reverse_drop: boolean;
    city: string;
    state: string;
  };
}

export interface EkartWebhookConfig {
  id: string;
  url: string;
  topics: Array<'track_updated' | 'shipment_created' | 'shipment_recreated'>;
  active: boolean;
}

export class EkartApiError extends AppError {
  responseBody?: unknown;

  constructor(message: string, statusCode = 502, responseBody?: unknown) {
    super(message, statusCode, 'EKART_API_ERROR');
    this.name = 'EkartApiError';
    this.responseBody = responseBody;
  }
}

interface TokenCache {
  accessToken: string;
  expiresAtMs: number;
}

let cachedToken: TokenCache | null = null;
const DEFAULT_TIMEOUT_MS = 15000;

export function isEkartConfigured(): boolean {
  return Boolean(
    env.EKART_CLIENT_ID &&
      env.EKART_USERNAME &&
      env.EKART_PASSWORD &&
      !env.EKART_CLIENT_ID.includes('replace_with') &&
      !env.EKART_PASSWORD.includes('replace_with')
  );
}

export function getEkartConfigStatus() {
  return {
    configured: isEkartConfigured(),
    baseUrl: env.EKART_BASE_URL,
    clientIdSet: Boolean(env.EKART_CLIENT_ID),
    pickupAlias: env.EKART_PICKUP_ALIAS,
    sellerName: env.EKART_SELLER_NAME,
    hasWebhookSecret: Boolean(env.EKART_WEBHOOK_SECRET),
  };
}

export function buildEkartTrackingUrl(trackingId?: string | null): string | null {
  if (!trackingId || !trackingId.trim()) return null;
  const base = env.EKART_BASE_URL.replace(/\/+$/, '');
  return `${base}/track/${encodeURIComponent(trackingId.trim())}`;
}

export function resetEkartTokenCache(): void {
  cachedToken = null;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new EkartApiError(`Ekart API request timed out after ${timeoutMs}ms`, 504);
    }
    throw new EkartApiError(
      `Ekart API network error: ${err instanceof Error ? err.message : 'Unknown error'}`,
      502
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function getEkartAccessToken(forceRefresh = false): Promise<string> {
  if (!isEkartConfigured()) {
    throw new EkartApiError(
      'Ekart credentials are not configured. Set EKART_CLIENT_ID, EKART_USERNAME, and EKART_PASSWORD in backend environment variables.',
      400
    );
  }

  const now = Date.now();
  // Reuse token if still valid for at least 5 minutes
  if (!forceRefresh && cachedToken && cachedToken.expiresAtMs - now > 5 * 60 * 1000) {
    return cachedToken.accessToken;
  }

  const base = env.EKART_BASE_URL.replace(/\/+$/, '');
  const url = `${base}/integrations/v2/auth/token/${encodeURIComponent(env.EKART_CLIENT_ID)}`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      username: env.EKART_USERNAME,
      password: env.EKART_PASSWORD,
    }),
  });

  const data = (await res.json().catch(() => null)) as
    | { access_token?: string; expires_in?: number; message?: string; error?: string }
    | null;

  if (!res.ok || !data?.access_token) {
    throw new EkartApiError(
      data?.message || data?.error || `Ekart authentication failed with HTTP ${res.status}`,
      res.status || 401,
      data
    );
  }

  const expiresInSec = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 86400;
  cachedToken = {
    accessToken: data.access_token,
    expiresAtMs: now + expiresInSec * 1000,
  };
  return cachedToken.accessToken;
}

async function ekartJsonRequest<T>(
  path: string,
  options: {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    body?: unknown;
    requiresAuth?: boolean;
    retryOnTransient?: boolean;
  }
): Promise<T> {
  const base = env.EKART_BASE_URL.replace(/\/+$/, '');
  const url = `${base}${path}`;
  const requiresAuth = options.requiresAuth !== false;
  const maxAttempts = options.retryOnTransient ? 2 : 1;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const headers: Record<string, string> = {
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
      return parsed as T;
    }

    const p = parsed as { message?: string; description?: string; remark?: string; error?: string } | null;
    const message =
      (p?.description && p?.message && p.description !== p.message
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

export async function testEkartConnection(): Promise<{
  ok: boolean;
  message: string;
  addressesCount?: number;
}> {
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
  } catch (err) {
    return {
      ok: true,
      message: `Authenticated with Ekart Elite API (token acquired; warehouse list check returned: ${err instanceof Error ? err.message : 'error'})`,
    };
  }
}

export async function checkEkartPincodeServiceability(
  pincode: string
): Promise<EkartServiceabilityV2Response> {
  return ekartJsonRequest<EkartServiceabilityV2Response>(
    `/api/v2/serviceability/${encodeURIComponent(pincode)}`,
    { method: 'GET', retryOnTransient: true }
  );
}

export async function getEkartAddresses(): Promise<Array<Record<string, unknown>>> {
  return ekartJsonRequest<Array<Record<string, unknown>>>('/api/v2/addresses', {
    method: 'GET',
    retryOnTransient: true,
  });
}

export async function createEkartShipment(
  payload: EkartCreateShipmentPayload
): Promise<EkartCreateShipmentResponse> {
  // Never auto-retry PUT /api/v1/package/create to avoid duplicate shipments
  const data = await ekartJsonRequest<EkartCreateShipmentResponse>('/api/v1/package/create', {
    method: 'PUT',
    body: payload,
    retryOnTransient: false,
  });
  if (!data?.status || !data?.tracking_id) {
    throw new EkartApiError(
      data?.remark || 'Ekart shipment creation did not return a tracking ID',
      502,
      data
    );
  }
  return data;
}

export async function setEkartDispatchDate(
  trackingIds: string[],
  dispatchDate: string
): Promise<{ data?: Array<{ status: boolean; remark: string; tracking_id: string }> }> {
  return ekartJsonRequest('/data/shipment/dispatch-date', {
    method: 'POST',
    body: { ids: trackingIds, dispatchDate },
    retryOnTransient: false,
  });
}

export async function cancelEkartShipment(
  trackingId: string
): Promise<{ status?: boolean; remark?: string; data?: unknown }> {
  return ekartJsonRequest(
    `/api/v1/package/cancel?tracking_id=${encodeURIComponent(trackingId)}`,
    {
      method: 'DELETE',
      retryOnTransient: false,
    }
  );
}

export async function downloadEkartLabel(
  trackingIds: string[],
  jsonOnly = false
): Promise<{ contentType: string; buffer?: Buffer; json?: unknown }> {
  const base = env.EKART_BASE_URL.replace(/\/+$/, '');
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
    throw new EkartApiError(
      (errJson as { message?: string } | null)?.message || `Failed to download label (${res.status})`,
      res.status,
      errJson
    );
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

export async function generateEkartManifest(trackingIds: string[]): Promise<{
  ctime: number;
  manifestNumber: number;
  manifestDownloadUrl: string;
}> {
  return ekartJsonRequest('/data/v2/generate/manifest', {
    method: 'POST',
    body: { ids: trackingIds },
    retryOnTransient: false,
  });
}

export async function trackEkartShipment(trackingId: string): Promise<EkartTrackResponse> {
  return ekartJsonRequest<EkartTrackResponse>(
    `/api/v1/track/${encodeURIComponent(trackingId)}`,
    {
      method: 'GET',
      requiresAuth: false, // /api/v1/track/{id} is documented with security: []
      retryOnTransient: true,
    }
  );
}

export async function submitEkartNdrAction(payload: {
  action: 'Re-Attempt' | 'RTO';
  wbn: string;
  date?: number;
  phone?: string;
  address?: string;
  instructions?: string;
}): Promise<{ status: boolean; remark: string; tracking_id: string }> {
  return ekartJsonRequest('/api/v2/package/ndr', {
    method: 'POST',
    body: payload,
    retryOnTransient: false,
  });
}

export async function listEkartWebhooks(): Promise<EkartWebhookConfig[]> {
  return ekartJsonRequest<EkartWebhookConfig[]>('/api/v2/webhook', {
    method: 'GET',
    retryOnTransient: true,
  });
}

export async function registerEkartWebhook(payload: {
  url: string;
  secret: string;
  topics: Array<'track_updated' | 'shipment_created' | 'shipment_recreated'>;
  active?: boolean;
}): Promise<EkartWebhookConfig> {
  return ekartJsonRequest<EkartWebhookConfig>('/api/v2/webhook', {
    method: 'POST',
    body: { active: true, ...payload },
    retryOnTransient: false,
  });
}

export function verifyEkartWebhookSignature(rawBody: string, signatureHeader?: string): boolean {
  const secret = env.EKART_WEBHOOK_SECRET;
  if (!secret || !signatureHeader) return false;

  const trimmedSig = signatureHeader.trim();
  const safeEqual = (a: string, b: string) => {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  };

  // Support `t=<ts>,v1=<hex>` format if present
  if (trimmedSig.includes('v1=')) {
    const parts = Object.fromEntries(
      trimmedSig.split(',').map((p) => {
        const idx = p.indexOf('=');
        return idx > 0 ? [p.slice(0, idx).trim(), p.slice(idx + 1).trim()] : [p, ''];
      })
    );
    if (parts.t && parts.v1) {
      const signedPayload = `${parts.t}.${rawBody}`;
      const expectedTsHex = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');
      if (safeEqual(parts.v1.toLowerCase(), expectedTsHex.toLowerCase())) {
        return true;
      }
    }
  }

  const normalizedSig = trimmedSig.replace(/^sha256=/i, '').trim();
  const expectedHex = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const expectedBase64 = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');

  return (
    safeEqual(normalizedSig.toLowerCase(), expectedHex.toLowerCase()) ||
    safeEqual(normalizedSig, expectedBase64)
  );
}

export function mapEkartStatusToShipmentStatus(ekartStatus?: string | null): ShipmentStatus {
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

export function mapShipmentStatusToOrderStatus(shipmentStatus: ShipmentStatus): OrderStatus | null {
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
