import { Router, Request, Response } from 'express';
import { prisma } from '../config/prisma';
import { requireCustomerAuth } from '../middleware/auth';
import { checkPincodeServiceability } from '../services/shippingProvider';
import { verifyEkartWebhookSignature } from '../services/ekartService';
import { processEkartWebhookPayload, reconcileActiveEkartShipments } from '../services/shipmentSyncService';
import { env } from '../config/env';
import { BadRequestError, ForbiddenError, NotFoundError, UnauthorizedError } from '../utils/errors';

const router = Router();

router.get('/pincode/:code', async (req: Request, res: Response) => {
  const code = String(req.params.code);
  const result = await checkPincodeServiceability(code);
  res.json({ success: true, data: result });
});

router.get('/track/:trackingNumber', requireCustomerAuth, async (req: Request, res: Response) => {
  const trackingNumber = String(req.params.trackingNumber);
  const shipment = await prisma.shipment.findFirst({
    where: {
      OR: [{ trackingNumber }, { ekartTrackingId: trackingNumber }, { awbNumber: trackingNumber }],
    },
    select: {
      id: true,
      carrier: true,
      serviceType: true,
      trackingNumber: true,
      awbNumber: true,
      ekartTrackingId: true,
      carrierTrackingUrl: true,
      status: true,
      pickupScheduledDate: true,
      pickupConfirmedAt: true,
      estimatedDelivery: true,
      shippedAt: true,
      deliveredAt: true,
      cancelledAt: true,
      statusSource: true,
      lastSyncedAt: true,
      lastError: true,
      ndrStatus: true,
      deliveryAttempts: true,
      events: {
        orderBy: { eventTime: 'asc' },
        select: {
          id: true,
          status: true,
          rawStatus: true,
          description: true,
          location: true,
          ndrStatus: true,
          eventTime: true,
        },
      },
      order: {
        select: { customerId: true, orderNumber: true, status: true, createdAt: true },
      },
    },
  });

  if (!shipment) throw new NotFoundError('Shipment tracking record not found');
  if (shipment.order.customerId !== req.customer!.id) {
    throw new ForbiddenError('Not authorized to view tracking for this shipment');
  }

  res.json({ success: true, data: shipment });
});

export async function ekartWebhookHandler(req: Request, res: Response): Promise<void> {
  const signature = (
    req.headers['x-ekart-signature'] ||
    req.headers['x-webhook-signature'] ||
    req.headers['x-hmac-sha256'] ||
    req.headers['x-signature']
  ) as string | undefined;

  if (!signature) {
    throw new UnauthorizedError('Missing Ekart webhook signature');
  }

  const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body);
  if (!verifyEkartWebhookSignature(rawBody, signature)) {
    throw new UnauthorizedError('Invalid Ekart webhook signature');
  }

  if (!req.body || typeof req.body !== 'object') {
    throw new BadRequestError('Invalid Ekart webhook payload');
  }

  const result = await processEkartWebhookPayload(req.body as Record<string, unknown>);
  res.json({ success: true, ...result });
}

router.post('/ekart/webhook', ekartWebhookHandler);

// Scheduled reconciliation endpoint (e.g. Vercel Cron) — read-only Ekart tracking poll
router.get('/ekart/reconcile', async (req: Request, res: Response) => {
  const cronSecret = process.env.CRON_SECRET || env.EKART_WEBHOOK_SECRET;
  const authHeader = req.headers.authorization || '';
  const provided = authHeader.replace(/^Bearer\s+/i, '').trim() || String(req.headers['x-cron-secret'] || '');
  if (cronSecret && provided !== cronSecret) {
    throw new UnauthorizedError('Invalid reconciliation secret');
  }
  const result = await reconcileActiveEkartShipments();
  res.json({ success: true, data: result });
});

export default router;
