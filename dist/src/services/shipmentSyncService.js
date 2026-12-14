"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getOrCreateDeliveryConfig = getOrCreateDeliveryConfig;
exports.bookOrderWithEkart = bookOrderWithEkart;
exports.scheduleEkartPickupForOrder = scheduleEkartPickupForOrder;
exports.cancelEkartShipmentForOrder = cancelEkartShipmentForOrder;
exports.generateManifestForOrder = generateManifestForOrder;
exports.handleEkartNdrForOrder = handleEkartNdrForOrder;
exports.applyTrackSnapshotToShipment = applyTrackSnapshotToShipment;
exports.syncEkartTrackingForOrder = syncEkartTrackingForOrder;
exports.reconcileActiveEkartShipments = reconcileActiveEkartShipments;
exports.processEkartWebhookPayload = processEkartWebhookPayload;
const crypto_1 = __importDefault(require("crypto"));
const client_1 = require("@prisma/client");
const prisma_1 = require("../config/prisma");
const env_1 = require("../config/env");
const weightCalculator_1 = require("./weightCalculator");
const errors_1 = require("../utils/errors");
const ekartService_1 = require("./ekartService");
function computeEventHash(shipmentId, status, ctimeMs, desc) {
    return crypto_1.default
        .createHash('sha256')
        .update(`${shipmentId}|${status}|${ctimeMs}|${desc}`)
        .digest('hex');
}
const inFlightBookings = new Set();
function requireValidPhone10(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length < 10) {
        throw new errors_1.BadRequestError('Recipient phone number is missing or invalid. A 10-digit mobile number is required before booking.');
    }
    return digits.slice(-10);
}
function requireValidPincode6(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (!/^[1-9][0-9]{5}$/.test(digits.slice(0, 6))) {
        throw new errors_1.BadRequestError('Delivery pincode is missing or invalid. A valid 6-digit Indian pincode is required before booking.');
    }
    return Number(digits.slice(0, 6));
}
async function getOrCreateDeliveryConfig() {
    return prisma_1.prisma.deliveryConfig.upsert({
        where: { id: 'ekart' },
        create: {
            id: 'ekart',
            provider: 'ekart',
            pickupAlias: env_1.env.EKART_PICKUP_ALIAS || 'Primary Warehouse',
            returnAlias: env_1.env.EKART_PICKUP_ALIAS || 'Primary Warehouse',
            sellerName: env_1.env.EKART_SELLER_NAME || 'The Sniff Co.',
            sellerAddress: env_1.env.EKART_SELLER_ADDRESS || '',
            sellerGstTin: env_1.env.EKART_SELLER_GST_TIN || '',
        },
        update: {},
    });
}
async function bookOrderWithEkart(options) {
    if (inFlightBookings.has(options.orderId)) {
        throw new errors_1.ConflictError('A shipment booking request is already in progress for this order. Please wait.');
    }
    inFlightBookings.add(options.orderId);
    try {
        return await executeBookOrderWithEkart(options);
    }
    finally {
        inFlightBookings.delete(options.orderId);
    }
}
async function executeBookOrderWithEkart(options) {
    const order = await prisma_1.prisma.order.findUnique({
        where: { id: options.orderId },
        include: {
            items: true,
            shipment: true,
        },
    });
    if (!order)
        throw new errors_1.NotFoundError('Order not found');
    if (order.isArchived) {
        throw new errors_1.BadRequestError('Archived test orders cannot be booked for shipment.');
    }
    if (order.status === 'CANCELLED' || order.status === 'REFUNDED') {
        throw new errors_1.BadRequestError('Cannot book shipment for a cancelled or refunded order');
    }
    if (order.status !== 'PACKED') {
        throw new errors_1.BadRequestError('Order must be marked as PACKED (Ready to Ship) before booking with Ekart');
    }
    if (order.shipment?.status === 'CANCELLED') {
        throw new errors_1.ConflictError('Cancelled shipments cannot be re-booked through an ordinary retry. Review the order before creating a new shipment.');
    }
    if (order.shipment?.ekartTrackingId &&
        order.shipment.status !== 'FAILED') {
        throw new errors_1.ConflictError(`Shipment is already booked with Ekart (Tracking ID: ${order.shipment.ekartTrackingId})`);
    }
    const config = await getOrCreateDeliveryConfig();
    if (!config.enabled) {
        throw new errors_1.BadRequestError('Ekart delivery integration is currently disabled in Delivery Settings.');
    }
    if (!config.pickupAlias.trim()) {
        throw new errors_1.BadRequestError('Pickup warehouse alias must be configured in Delivery Settings before booking.');
    }
    if (!config.sellerAddress.trim() || !config.sellerGstTin.trim()) {
        throw new errors_1.BadRequestError('Seller address and GSTIN must be configured in Delivery Settings before booking with Ekart');
    }
    const addr = (order.shippingAddressSnapshot || {});
    const dropAddressLine = [addr.addressLine1, addr.addressLine2, addr.landmark]
        .filter((v) => typeof v === 'string' && v.trim().length > 0)
        .join(', ');
    if (dropAddressLine.trim().length < 5) {
        throw new errors_1.BadRequestError('Delivery street address is missing or too short. Please verify the shipping address before booking.');
    }
    const dropCity = typeof addr.city === 'string' ? addr.city.trim() : '';
    const dropState = typeof addr.state === 'string' ? addr.state.trim() : '';
    if (!dropCity || !dropState) {
        throw new errors_1.BadRequestError('Delivery city and state are required before booking with Ekart.');
    }
    const totalAmount = Math.max(1, order.totalAmount);
    const taxValue = Math.max(0, order.taxAmount);
    const taxableAmount = Math.max(1, totalAmount - taxValue);
    const isCod = order.paymentMethod === 'COD';
    const codAmount = isCod ? Math.min(49999, totalAmount) : 0;
    const totalQuantity = Math.max(1, order.items.reduce((sum, item) => sum + item.quantity, 0));
    const productsDesc = order.items
        .map((i) => `${i.productName} (${i.packSizeLabel}) x${i.quantity}`)
        .join(', ')
        .slice(0, 200) || 'Pet Care Products';
    const serviceType = options.serviceType || (config.defaultServiceType === 'EXPRESS' ? 'EXPRESS' : 'SURFACE');
    // Backend is the single source of truth for shipment weight; ignore any client-supplied weight.
    const weightCalc = (0, weightCalculator_1.calculateOrderShipmentWeight)(order.items, config.outerPackagingWeightGrams);
    if (!weightCalc.valid || !weightCalc.finalShipmentWeightGrams) {
        const affected = weightCalc.missingWeightItems
            .map((m) => `${m.productName}${m.packSizeLabel ? ` (${m.packSizeLabel})` : ''}`)
            .join(', ');
        throw new errors_1.BadRequestError(`Cannot book shipment: missing verified shipping weight for ${affected}. Set Individual Shipping Weight in Admin Products first.`);
    }
    const weight = weightCalc.finalShipmentWeightGrams;
    const length = Math.max(1, options.lengthCm ?? config.defaultLengthCm);
    const width = Math.max(1, options.widthCm ?? config.defaultWidthCm);
    const height = Math.max(1, options.heightCm ?? config.defaultHeightCm);
    const dropPhone = requireValidPhone10(addr.phone || order.customerPhoneSnapshot);
    const dropPin = requireValidPincode6(addr.pincode);
    const rawAltDigits = String(addr.alternatePhone || '').replace(/\D/g, '');
    const altPhone = rawAltDigits.length >= 10 && rawAltDigits.slice(-10) !== dropPhone
        ? rawAltDigits.slice(-10)
        : undefined;
    const payload = {
        seller_name: config.sellerName,
        seller_address: config.sellerAddress,
        seller_gst_tin: config.sellerGstTin,
        consignee_gst_amount: 0,
        order_number: order.orderNumber,
        invoice_number: `INV-${order.orderNumber}`,
        invoice_date: order.createdAt.toISOString().slice(0, 10),
        consignee_name: String(addr.recipientName || order.customerNameSnapshot || 'Customer'),
        ...(altPhone ? { consignee_alternate_phone: altPhone } : {}),
        products_desc: productsDesc,
        payment_mode: (isCod ? 'COD' : 'Prepaid'),
        category_of_goods: 'Pet Care',
        total_amount: totalAmount,
        tax_value: taxValue,
        taxable_amount: taxableAmount,
        commodity_value: String(taxableAmount),
        cod_amount: codAmount,
        quantity: totalQuantity,
        weight,
        length,
        height,
        width,
        return_reason: '',
        drop_location: {
            address: dropAddressLine,
            city: dropCity,
            state: dropState,
            country: 'India',
            name: String(addr.recipientName || order.customerNameSnapshot || 'Customer'),
            phone: Number(dropPhone),
            pin: dropPin,
        },
        pickup_location: { name: config.pickupAlias },
        return_location: { name: config.returnAlias || config.pickupAlias },
        service: serviceType,
        ...(options.delayedDispatch
            ? { delayed_dispatch: true }
            : options.preferredDispatchDate
                ? { preferred_dispatch_date: options.preferredDispatchDate }
                : {}),
    };
    try {
        const ekartRes = await (0, ekartService_1.createEkartShipment)(payload);
        const trackingId = ekartRes.tracking_id;
        const awb = ekartRes.barcodes?.wbn || trackingId;
        const trackingUrl = (0, ekartService_1.buildEkartTrackingUrl)(trackingId);
        const now = new Date();
        const initialStatus = options.preferredDispatchDate
            ? 'PICKUP_SCHEDULED'
            : 'MANIFESTED';
        const shipment = await prisma_1.prisma.$transaction(async (tx) => {
            const saved = await tx.shipment.upsert({
                where: { orderId: order.id },
                create: {
                    orderId: order.id,
                    provider: 'ekart',
                    carrier: ekartRes.vendor ? `Ekart (${ekartRes.vendor})` : 'Ekart Logistics',
                    shippingMethod: order.shipment?.shippingMethod || 'standard',
                    serviceType,
                    trackingNumber: trackingId,
                    awbNumber: awb,
                    ekartTrackingId: trackingId,
                    vendorName: ekartRes.vendor,
                    waybillNumber: ekartRes.barcodes?.wbn,
                    codWaybillNumber: ekartRes.barcodes?.cod || null,
                    carrierTrackingUrl: trackingUrl,
                    status: initialStatus,
                    paymentMode: isCod ? 'COD' : 'Prepaid',
                    codAmount,
                    weightGrams: weight,
                    lengthCm: length,
                    widthCm: width,
                    heightCm: height,
                    pickupScheduledDate: options.preferredDispatchDate
                        ? new Date(options.preferredDispatchDate)
                        : null,
                    approvedByAdminId: options.adminId,
                    approvedAt: now,
                    statusSource: 'EKART_API',
                    lastSyncedAt: now,
                    lastError: null,
                    rawResponse: ekartRes,
                },
                update: {
                    provider: 'ekart',
                    carrier: ekartRes.vendor ? `Ekart (${ekartRes.vendor})` : 'Ekart Logistics',
                    serviceType,
                    trackingNumber: trackingId,
                    awbNumber: awb,
                    ekartTrackingId: trackingId,
                    vendorName: ekartRes.vendor,
                    waybillNumber: ekartRes.barcodes?.wbn,
                    codWaybillNumber: ekartRes.barcodes?.cod || null,
                    carrierTrackingUrl: trackingUrl,
                    status: initialStatus,
                    paymentMode: isCod ? 'COD' : 'Prepaid',
                    codAmount,
                    weightGrams: weight,
                    lengthCm: length,
                    widthCm: width,
                    heightCm: height,
                    pickupScheduledDate: options.preferredDispatchDate
                        ? new Date(options.preferredDispatchDate)
                        : null,
                    approvedByAdminId: options.adminId,
                    approvedAt: now,
                    statusSource: 'EKART_API',
                    lastSyncedAt: now,
                    lastError: null,
                    rawResponse: ekartRes,
                },
            });
            await tx.shipmentBookingAttempt.create({
                data: {
                    orderId: order.id,
                    shipmentId: saved.id,
                    adminId: options.adminId,
                    action: 'BOOK',
                    success: true,
                    httpStatus: 200,
                    requestPayload: payload,
                    responsePayload: ekartRes,
                },
            });
            await tx.orderStatusHistory.create({
                data: {
                    orderId: order.id,
                    status: order.status,
                    note: `Booked with Ekart Logistics (AWB: ${awb})`,
                    updatedBy: options.adminId,
                    carrier: saved.carrier,
                    trackingNumber: trackingId,
                    carrierTrackingUrl: trackingUrl,
                },
            });
            return saved;
        });
        return shipment;
    }
    catch (err) {
        const errorMessage = err instanceof Error ? err.message : 'Ekart shipment booking failed';
        const httpStatus = err instanceof ekartService_1.EkartApiError ? err.statusCode : 500;
        const responsePayload = err instanceof ekartService_1.EkartApiError ? err.responseBody : undefined;
        await prisma_1.prisma.$transaction(async (tx) => {
            const failedShipment = await tx.shipment.upsert({
                where: { orderId: order.id },
                create: {
                    orderId: order.id,
                    provider: 'ekart',
                    carrier: 'Ekart Logistics',
                    status: 'FAILED',
                    paymentMode: isCod ? 'COD' : 'Prepaid',
                    codAmount,
                    weightGrams: weight,
                    lengthCm: length,
                    widthCm: width,
                    heightCm: height,
                    approvedByAdminId: options.adminId,
                    approvedAt: new Date(),
                    lastError: errorMessage,
                },
                update: {
                    status: order.shipment?.ekartTrackingId ? order.shipment.status : 'FAILED',
                    lastError: errorMessage,
                },
            });
            await tx.shipmentBookingAttempt.create({
                data: {
                    orderId: order.id,
                    shipmentId: failedShipment.id,
                    adminId: options.adminId,
                    action: 'BOOK',
                    success: false,
                    httpStatus,
                    errorMessage,
                    requestPayload: payload,
                    responsePayload: (responsePayload ?? {}),
                },
            });
        });
        throw err;
    }
}
async function scheduleEkartPickupForOrder(orderId, dispatchDate, adminId) {
    const shipment = await prisma_1.prisma.shipment.findUnique({ where: { orderId } });
    if (!shipment || !shipment.ekartTrackingId) {
        throw new errors_1.NotFoundError('Ekart shipment not found for this order. Book the shipment first.');
    }
    if (['CANCELLED', 'DELIVERED', 'RTO_DELIVERED'].includes(shipment.status)) {
        throw new errors_1.BadRequestError(`Cannot schedule pickup when shipment is ${shipment.status}`);
    }
    if (shipment.pickupScheduledDate && shipment.status === 'PICKUP_SCHEDULED') {
        const existingDate = shipment.pickupScheduledDate.toISOString().slice(0, 10);
        if (existingDate === dispatchDate) {
            throw new errors_1.ConflictError(`Pickup is already scheduled for ${dispatchDate}`);
        }
    }
    try {
        const res = await (0, ekartService_1.setEkartDispatchDate)([shipment.ekartTrackingId], dispatchDate);
        const updated = await prisma_1.prisma.$transaction(async (tx) => {
            const s = await tx.shipment.update({
                where: { id: shipment.id },
                data: {
                    pickupScheduledDate: new Date(dispatchDate),
                    status: shipment.status === 'MANIFESTED' ? 'PICKUP_SCHEDULED' : shipment.status,
                    lastError: null,
                },
            });
            await tx.shipmentBookingAttempt.create({
                data: {
                    orderId,
                    shipmentId: shipment.id,
                    adminId,
                    action: 'SCHEDULE_PICKUP',
                    success: true,
                    httpStatus: 200,
                    requestPayload: { ids: [shipment.ekartTrackingId], dispatchDate },
                    responsePayload: res,
                },
            });
            return s;
        });
        return updated;
    }
    catch (err) {
        const errorMessage = err instanceof Error ? err.message : 'Pickup scheduling failed';
        await prisma_1.prisma.shipmentBookingAttempt.create({
            data: {
                orderId,
                shipmentId: shipment.id,
                adminId,
                action: 'SCHEDULE_PICKUP',
                success: false,
                httpStatus: err instanceof ekartService_1.EkartApiError ? err.statusCode : 500,
                errorMessage,
                requestPayload: { ids: [shipment.ekartTrackingId], dispatchDate },
            },
        });
        throw err;
    }
}
async function cancelEkartShipmentForOrder(orderId, adminId, reason) {
    const shipment = await prisma_1.prisma.shipment.findUnique({ where: { orderId } });
    if (!shipment || !shipment.ekartTrackingId) {
        throw new errors_1.NotFoundError('No active Ekart shipment found for this order');
    }
    if (shipment.status === 'CANCELLED') {
        throw new errors_1.ConflictError('Shipment is already cancelled');
    }
    if (['DELIVERED', 'RTO_DELIVERED'].includes(shipment.status)) {
        throw new errors_1.BadRequestError('Cannot cancel a delivered shipment');
    }
    const res = await (0, ekartService_1.cancelEkartShipment)(shipment.ekartTrackingId);
    return prisma_1.prisma.$transaction(async (tx) => {
        const updated = await tx.shipment.update({
            where: { id: shipment.id },
            data: {
                status: 'CANCELLED',
                cancelledAt: new Date(),
                statusSource: 'ADMIN',
                lastSyncedAt: new Date(),
                lastError: null,
            },
        });
        await tx.shipmentBookingAttempt.create({
            data: {
                orderId,
                shipmentId: shipment.id,
                adminId,
                action: 'CANCEL',
                success: true,
                httpStatus: 200,
                requestPayload: { trackingId: shipment.ekartTrackingId, reason: reason || null },
                responsePayload: res,
            },
        });
        await tx.orderStatusHistory.create({
            data: {
                orderId,
                status: 'PACKED',
                note: `Ekart shipment ${shipment.ekartTrackingId} cancelled${reason ? `: ${reason}` : ''}`,
                updatedBy: adminId,
            },
        });
        return updated;
    });
}
async function generateManifestForOrder(orderId, _adminId) {
    const shipment = await prisma_1.prisma.shipment.findUnique({ where: { orderId } });
    if (!shipment || !shipment.ekartTrackingId) {
        throw new errors_1.NotFoundError('No Ekart shipment found for this order');
    }
    const manifest = await (0, ekartService_1.generateEkartManifest)([shipment.ekartTrackingId]);
    return prisma_1.prisma.shipment.update({
        where: { id: shipment.id },
        data: {
            manifestNumber: String(manifest.manifestNumber),
            manifestUrl: manifest.manifestDownloadUrl,
            status: shipment.status === 'PENDING' ? 'MANIFESTED' : shipment.status,
        },
    });
}
async function handleEkartNdrForOrder(orderId, adminId, input) {
    const shipment = await prisma_1.prisma.shipment.findUnique({ where: { orderId } });
    if (!shipment || !shipment.ekartTrackingId) {
        throw new errors_1.NotFoundError('No Ekart shipment found for this order');
    }
    const res = await (0, ekartService_1.submitEkartNdrAction)({
        action: input.action,
        wbn: shipment.ekartTrackingId,
        date: input.date,
        phone: input.phone,
        address: input.address,
        instructions: input.instructions,
    });
    return prisma_1.prisma.$transaction(async (tx) => {
        const updated = await tx.shipment.update({
            where: { id: shipment.id },
            data: {
                status: input.action === 'RTO' ? 'RTO_INITIATED' : shipment.status,
                lastError: null,
            },
        });
        await tx.shipmentBookingAttempt.create({
            data: {
                orderId,
                shipmentId: shipment.id,
                adminId,
                action: input.action === 'RTO' ? 'NDR_RTO' : 'NDR_REATTEMPT',
                success: true,
                httpStatus: 200,
                requestPayload: input,
                responsePayload: res,
            },
        });
        return updated;
    });
}
async function applyTrackSnapshotToShipment(shipmentId, trackData, source) {
    const shipment = await prisma_1.prisma.shipment.findUnique({
        where: { id: shipmentId },
        include: { order: true },
    });
    if (!shipment)
        throw new errors_1.NotFoundError('Shipment not found');
    const mappedShipmentStatus = (0, ekartService_1.mapEkartStatusToShipmentStatus)(trackData.track?.status);
    const mappedOrderStatus = (0, ekartService_1.mapShipmentStatusToOrderStatus)(mappedShipmentStatus);
    const now = new Date();
    const statusSource = source === 'WEBHOOK' ? 'EKART_WEBHOOK' : 'EKART_POLL';
    // Determine the latest timestamp from this snapshot to guard against out-of-order events
    const detailTimes = (Array.isArray(trackData.track?.details) ? trackData.track.details : [])
        .map((d) => (typeof d.ctime === 'number' ? d.ctime : 0))
        .filter((t) => t > 0);
    const topCtime = typeof trackData.track?.ctime === 'number' && trackData.track.ctime > 0 ? trackData.track.ctime : 0;
    const maxMs = Math.max(topCtime, ...detailTimes, 0);
    const incomingEventTime = maxMs > 0 ? new Date(maxMs) : now;
    const isStaleEvent = Boolean(shipment.lastEventTime && incomingEventTime < shipment.lastEventTime);
    const eventsToInsert = [];
    const details = Array.isArray(trackData.track?.details) ? trackData.track.details : [];
    for (const d of details) {
        const ctime = typeof d.ctime === 'number' ? d.ctime : Date.now();
        const desc = d.desc || d.status || 'Tracking update';
        eventsToInsert.push({
            shipmentId: shipment.id,
            status: (0, ekartService_1.mapEkartStatusToShipmentStatus)(d.status),
            rawStatus: d.status,
            description: desc,
            location: d.location || null,
            ndrStatus: d.ndrStatus || null,
            eventTime: new Date(ctime),
            source,
            eventHash: computeEventHash(shipment.id, d.status, ctime, desc),
            rawPayload: d,
        });
    }
    if (eventsToInsert.length === 0 && trackData.track?.status) {
        const ctime = typeof trackData.track.ctime === 'number' ? trackData.track.ctime : Date.now();
        const desc = trackData.track.desc || trackData.track.status;
        eventsToInsert.push({
            shipmentId: shipment.id,
            status: mappedShipmentStatus,
            rawStatus: trackData.track.status,
            description: desc,
            location: trackData.track.location || null,
            ndrStatus: trackData.track.ndrStatus || null,
            eventTime: new Date(ctime),
            source,
            eventHash: computeEventHash(shipment.id, trackData.track.status, ctime, desc),
            rawPayload: trackData.track,
        });
    }
    return prisma_1.prisma.$transaction(async (tx) => {
        if (eventsToInsert.length > 0) {
            await tx.shipmentTrackingEvent.createMany({
                data: eventsToInsert,
                skipDuplicates: true,
            });
        }
        if (isStaleEvent) {
            return tx.shipment.update({
                where: { id: shipment.id },
                data: { lastSyncedAt: now, lastError: null },
                include: { events: { orderBy: { eventTime: 'desc' } } },
            });
        }
        const cancelledAtValue = mappedShipmentStatus === 'CANCELLED'
            ? shipment.cancelledAt ?? incomingEventTime
            : shipment.cancelledAt;
        const updatedShipment = await tx.shipment.update({
            where: { id: shipment.id },
            data: {
                status: mappedShipmentStatus,
                statusSource,
                lastEventTime: incomingEventTime,
                cancelledAt: cancelledAtValue,
                cancellationDetails: mappedShipmentStatus === 'CANCELLED'
                    ? trackData.track?.desc || trackData.track?.status || shipment.cancellationDetails
                    : shipment.cancellationDetails,
                ndrStatus: trackData.track?.ndrStatus || null,
                ndrActions: (trackData.track?.ndrActions ?? client_1.Prisma.JsonNull),
                deliveryAttempts: trackData.track?.attempts ?? shipment.deliveryAttempts,
                estimatedDelivery: trackData.edd ? new Date(trackData.edd) : shipment.estimatedDelivery,
                pickupConfirmedAt: trackData.track?.pickupTime
                    ? new Date(trackData.track.pickupTime)
                    : shipment.pickupConfirmedAt,
                shippedAt: mappedShipmentStatus === 'IN_TRANSIT' && !shipment.shippedAt
                    ? now
                    : shipment.shippedAt,
                deliveredAt: mappedShipmentStatus === 'DELIVERED' && !shipment.deliveredAt
                    ? now
                    : shipment.deliveredAt,
                lastSyncedAt: now,
                lastError: null,
                trackingUpdates: eventsToInsert,
            },
            include: { events: { orderBy: { eventTime: 'desc' } } },
        });
        if (mappedShipmentStatus === 'CANCELLED' && shipment.status !== 'CANCELLED') {
            await tx.orderStatusHistory.create({
                data: {
                    orderId: shipment.orderId,
                    status: shipment.order.status,
                    note: `Ekart shipment cancelled (${trackData.track?.desc || trackData.track?.status || 'Cancelled in Ekart'})`,
                    updatedBy: `ekart:${source.toLowerCase()}`,
                    carrier: shipment.carrier,
                    trackingNumber: shipment.ekartTrackingId || shipment.trackingNumber,
                    carrierTrackingUrl: shipment.carrierTrackingUrl,
                },
            });
        }
        else if (mappedOrderStatus &&
            mappedOrderStatus !== shipment.order.status &&
            !['CANCELLED', 'REFUNDED'].includes(shipment.order.status)) {
            await tx.order.update({
                where: { id: shipment.orderId },
                data: {
                    status: mappedOrderStatus,
                    ...(mappedOrderStatus === 'DELIVERED' && shipment.order.paymentMethod === 'COD'
                        ? { paymentStatus: 'CAPTURED' }
                        : {}),
                },
            });
            await tx.orderStatusHistory.create({
                data: {
                    orderId: shipment.orderId,
                    status: mappedOrderStatus,
                    note: `Ekart tracking update: ${trackData.track?.desc || trackData.track?.status}`,
                    updatedBy: `ekart:${source.toLowerCase()}`,
                    carrier: shipment.carrier,
                    trackingNumber: shipment.ekartTrackingId || shipment.trackingNumber,
                    carrierTrackingUrl: shipment.carrierTrackingUrl,
                },
            });
        }
        return updatedShipment;
    });
}
async function syncEkartTrackingForOrder(orderId) {
    const shipment = await prisma_1.prisma.shipment.findUnique({ where: { orderId } });
    if (!shipment || !shipment.ekartTrackingId) {
        throw new errors_1.NotFoundError('No Ekart shipment found for this order');
    }
    try {
        const trackData = await (0, ekartService_1.trackEkartShipment)(shipment.ekartTrackingId);
        return await applyTrackSnapshotToShipment(shipment.id, trackData, 'POLL');
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : 'Ekart tracking sync failed';
        await prisma_1.prisma.shipment.update({
            where: { id: shipment.id },
            data: { lastError: msg },
        }).catch(() => { });
        throw err;
    }
}
async function reconcileActiveEkartShipments() {
    const activeShipments = await prisma_1.prisma.shipment.findMany({
        where: {
            provider: 'ekart',
            ekartTrackingId: { not: null },
            order: { isArchived: false },
            status: { in: ['MANIFESTED', 'PICKUP_SCHEDULED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'NDR', 'RTO_INITIATED'] },
        },
        take: 30,
        orderBy: { lastSyncedAt: 'asc' },
    });
    let synced = 0;
    let failed = 0;
    for (const s of activeShipments) {
        try {
            await syncEkartTrackingForOrder(s.orderId);
            synced++;
        }
        catch {
            failed++;
        }
    }
    return { checked: activeShipments.length, synced, failed };
}
async function processEkartWebhookPayload(payload) {
    const trackingId = (typeof payload.id === 'string' && payload.id) ||
        (typeof payload.tracking_id === 'string' && payload.tracking_id) ||
        (typeof payload.wbn === 'string' && payload.wbn) ||
        null;
    if (!trackingId) {
        throw new errors_1.BadRequestError('Webhook payload missing shipment tracking id');
    }
    const shipment = await prisma_1.prisma.shipment.findFirst({
        where: {
            OR: [
                { ekartTrackingId: trackingId },
                { trackingNumber: trackingId },
                { awbNumber: trackingId },
            ],
        },
    });
    if (!shipment) {
        return { processed: false, reason: 'Unknown tracking ID' };
    }
    const statusStr = typeof payload.status === 'string' ? payload.status : '';
    if (!statusStr) {
        // shipment_created / shipment_recreated webhook
        await prisma_1.prisma.shipment.update({
            where: { id: shipment.id },
            data: {
                waybillNumber: typeof payload.wbn === 'string' ? payload.wbn : shipment.waybillNumber,
                vendorName: typeof payload.vendor === 'string' ? payload.vendor : shipment.vendorName,
                lastSyncedAt: new Date(),
            },
        });
        return { processed: true, shipmentId: shipment.id, eventType: 'shipment_metadata' };
    }
    const syntheticTrack = {
        _id: trackingId,
        edd: typeof payload.edd === 'number' ? payload.edd : undefined,
        order_number: typeof payload.orderNumber === 'string' ? payload.orderNumber : undefined,
        track: {
            status: statusStr,
            ctime: typeof payload.ctime === 'number' ? payload.ctime : Date.now(),
            pickupTime: typeof payload.pickupTime === 'number' ? payload.pickupTime : undefined,
            desc: typeof payload.desc === 'string' ? payload.desc : statusStr,
            location: typeof payload.location === 'string' ? payload.location : undefined,
            attempts: payload.attempts !== undefined ? Number(payload.attempts) || 0 : undefined,
        },
    };
    await applyTrackSnapshotToShipment(shipment.id, syntheticTrack, 'WEBHOOK');
    return { processed: true, shipmentId: shipment.id, eventType: 'track_updated' };
}
