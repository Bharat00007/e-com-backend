export interface WeightCalculableItem {
  id?: string;
  productName: string;
  packSizeLabel: string;
  sku: string;
  quantity: number;
  netWeightGrams?: number | null;
  shippingWeightGrams?: number | null;
  packagingWeightGrams?: number | null;
  weightStatus?: 'ESTIMATED' | 'VERIFIED' | string | null;
}

export interface MissingWeightItem {
  sku: string;
  productName: string;
  packSizeLabel: string;
  reason: string;
}

export interface ItemWeightBreakdown {
  sku: string;
  productName: string;
  packSizeLabel: string;
  quantity: number;
  netWeightGrams: number | null;
  shippingWeightGrams: number | null;
  packagingWeightGrams: number;
  lineShippingWeightGrams: number | null;
}

export interface OrderWeightCalculation {
  valid: boolean;
  weightStatus: 'ESTIMATED' | 'VERIFIED';
  hasEstimatedWeights: boolean;
  totalNetWeightGrams: number;
  totalItemsShippingWeightGrams: number;
  outerPackagingWeightGrams: number;
  finalShipmentWeightGrams: number | null;
  finalShipmentWeightKg: number | null;
  missingWeightItems: MissingWeightItem[];
  itemBreakdown: ItemWeightBreakdown[];
}

export function calculateOrderShipmentWeight(
  items: WeightCalculableItem[],
  outerPackagingWeightGrams = 0
): OrderWeightCalculation {
  const safeOuterPkg =
    Number.isFinite(outerPackagingWeightGrams) && outerPackagingWeightGrams >= 0
      ? Math.round(outerPackagingWeightGrams)
      : 0;

  if (!Array.isArray(items) || items.length === 0) {
    return {
      valid: false,
      weightStatus: 'ESTIMATED',
      hasEstimatedWeights: false,
      totalNetWeightGrams: 0,
      totalItemsShippingWeightGrams: 0,
      outerPackagingWeightGrams: safeOuterPkg,
      finalShipmentWeightGrams: null,
      finalShipmentWeightKg: null,
      missingWeightItems: [
        {
          sku: 'N/A',
          productName: 'Order',
          packSizeLabel: '',
          reason: 'Order has no line items to calculate weight from.',
        },
      ],
      itemBreakdown: [],
    };
  }

  let totalNetWeightGrams = 0;
  let totalItemsShippingWeightGrams = 0;
  let hasEstimatedWeights = false;
  const missingWeightItems: MissingWeightItem[] = [];
  const itemBreakdown: ItemWeightBreakdown[] = [];

  for (const item of items) {
    if (item.weightStatus !== 'VERIFIED') {
      hasEstimatedWeights = true;
    }
    const qty = Number(item.quantity);
    if (!Number.isInteger(qty) || qty <= 0) {
      missingWeightItems.push({
        sku: item.sku,
        productName: item.productName,
        packSizeLabel: item.packSizeLabel,
        reason: `Invalid quantity (${item.quantity})`,
      });
      continue;
    }

    const net =
      typeof item.netWeightGrams === 'number' && Number.isFinite(item.netWeightGrams) && item.netWeightGrams > 0
        ? Math.round(item.netWeightGrams)
        : null;
    if (net !== null) {
      totalNetWeightGrams += net * qty;
    }

    const ship =
      typeof item.shippingWeightGrams === 'number' &&
      Number.isFinite(item.shippingWeightGrams) &&
      item.shippingWeightGrams > 0
        ? Math.round(item.shippingWeightGrams)
        : null;

    const unitPkg =
      typeof item.packagingWeightGrams === 'number' &&
      Number.isFinite(item.packagingWeightGrams) &&
      item.packagingWeightGrams >= 0
        ? Math.round(item.packagingWeightGrams)
        : 0;

    if (ship === null) {
      missingWeightItems.push({
        sku: item.sku,
        productName: item.productName,
        packSizeLabel: item.packSizeLabel,
        reason: 'Individual shipping weight is missing or invalid.',
      });
      itemBreakdown.push({
        sku: item.sku,
        productName: item.productName,
        packSizeLabel: item.packSizeLabel,
        quantity: qty,
        netWeightGrams: net,
        shippingWeightGrams: null,
        packagingWeightGrams: unitPkg,
        lineShippingWeightGrams: null,
      });
      continue;
    }

    // shippingWeightGrams is the individual packed product weight (already includes unit packaging allowance).
    const lineShip = ship * qty;
    totalItemsShippingWeightGrams += lineShip;
    itemBreakdown.push({
      sku: item.sku,
      productName: item.productName,
      packSizeLabel: item.packSizeLabel,
      quantity: qty,
      netWeightGrams: net,
      shippingWeightGrams: ship,
      packagingWeightGrams: unitPkg,
      lineShippingWeightGrams: lineShip,
    });
  }

  const valid = missingWeightItems.length === 0 && totalItemsShippingWeightGrams > 0;
  const finalShipmentWeightGrams = valid ? totalItemsShippingWeightGrams + safeOuterPkg : null;
  const finalShipmentWeightKg =
    finalShipmentWeightGrams !== null ? Number((finalShipmentWeightGrams / 1000).toFixed(3)) : null;

  return {
    valid,
    weightStatus: hasEstimatedWeights ? 'ESTIMATED' : 'VERIFIED',
    hasEstimatedWeights,
    totalNetWeightGrams,
    totalItemsShippingWeightGrams,
    outerPackagingWeightGrams: safeOuterPkg,
    finalShipmentWeightGrams,
    finalShipmentWeightKg,
    missingWeightItems,
    itemBreakdown,
  };
}

export function buildOrderItemWeightSnapshot(
  variant: {
    weightGrams?: number | null;
    shippingWeightGrams?: number | null;
    packagingWeightGrams?: number | null;
    weightStatus?: 'ESTIMATED' | 'VERIFIED' | string | null;
  },
  quantity: number
) {
  const netWeightGrams =
    typeof variant.weightGrams === 'number' && variant.weightGrams > 0
      ? Math.round(variant.weightGrams)
      : null;
  const shippingWeightGrams =
    typeof variant.shippingWeightGrams === 'number' && variant.shippingWeightGrams > 0
      ? Math.round(variant.shippingWeightGrams)
      : null;
  const packagingWeightGrams =
    typeof variant.packagingWeightGrams === 'number' && variant.packagingWeightGrams >= 0
      ? Math.round(variant.packagingWeightGrams)
      : 0;
  const lineShippingWeightGrams =
    shippingWeightGrams !== null ? shippingWeightGrams * quantity : null;
  const weightStatus = variant.weightStatus === 'VERIFIED' ? ('VERIFIED' as const) : ('ESTIMATED' as const);

  return {
    netWeightGrams,
    shippingWeightGrams,
    packagingWeightGrams,
    lineShippingWeightGrams,
    weightStatus,
  };
}
