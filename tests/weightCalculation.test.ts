import { describe, it, expect } from 'vitest';
import {
  buildOrderItemWeightSnapshot,
  calculateOrderShipmentWeight,
} from '../src/services/weightCalculator';
import { adminProductSchema } from '../src/validators/schemas';

describe('Centralized Product & Shipment Weight Calculation (17 Scenarios)', () => {
  it('1. One 10 kg cat litter product -> 10,000 g (10 kg)', () => {
    const res = calculateOrderShipmentWeight([
      {
        productName: 'Clumping Cat Litter (10 kg Pack)',
        packSizeLabel: '10 kg',
        sku: 'SNC-LITTER-BULK-10KG',
        quantity: 1,
        netWeightGrams: 10000,
        shippingWeightGrams: 10000,
      },
    ]);
    expect(res.valid).toBe(true);
    expect(res.finalShipmentWeightGrams).toBe(10000);
    expect(res.finalShipmentWeightKg).toBe(10);
  });

  it('2. One 5 kg cat litter product -> 5,000 g (5 kg)', () => {
    const res = calculateOrderShipmentWeight([
      {
        productName: 'Clumping Cat Litter with Activated Carbon',
        packSizeLabel: '5 kg',
        sku: 'SNC-LITTER-5KG',
        quantity: 1,
        netWeightGrams: 5000,
        shippingWeightGrams: 5000,
      },
    ]);
    expect(res.valid).toBe(true);
    expect(res.finalShipmentWeightGrams).toBe(5000);
    expect(res.finalShipmentWeightKg).toBe(5);
  });

  it('3. One shampoo with a verified shipping weight -> 220 g', () => {
    const res = calculateOrderShipmentWeight([
      {
        productName: 'Soft & Silky Shampoo for Dogs',
        packSizeLabel: '200 ml',
        sku: 'SNC-SHAMPOO-200ML',
        quantity: 1,
        netWeightGrams: 220,
        shippingWeightGrams: 220,
      },
    ]);
    expect(res.valid).toBe(true);
    expect(res.finalShipmentWeightGrams).toBe(220);
  });

  it('4. Shampoo with only volume spec and no shipping weight -> blocked (not 500g fallback)', () => {
    const res = calculateOrderShipmentWeight([
      {
        productName: 'One-Piece',
        packSizeLabel: '500ml',
        sku: 'SNIFF-9303',
        quantity: 1,
        netWeightGrams: null,
        shippingWeightGrams: null,
      },
    ]);
    expect(res.valid).toBe(false);
    expect(res.finalShipmentWeightGrams).toBeNull();
    expect(res.missingWeightItems).toHaveLength(1);
    expect(res.missingWeightItems[0].sku).toBe('SNIFF-9303');
  });

  it('5. 10 kg cat litter + 220 g shampoo in the same order -> 10,220 g', () => {
    const res = calculateOrderShipmentWeight([
      {
        productName: 'Clumping Cat Litter',
        packSizeLabel: '10 kg',
        sku: 'SNC-LITTER-10KG',
        quantity: 1,
        netWeightGrams: 10000,
        shippingWeightGrams: 10000,
      },
      {
        productName: 'Soft & Silky Shampoo for Dogs',
        packSizeLabel: '200 ml',
        sku: 'SNC-SHAMPOO-200ML',
        quantity: 1,
        netWeightGrams: 220,
        shippingWeightGrams: 220,
      },
    ]);
    expect(res.valid).toBe(true);
    expect(res.finalShipmentWeightGrams).toBe(10220);
    expect(res.finalShipmentWeightKg).toBe(10.22);
  });

  it('6. Multiple quantities of the same product -> 3 x 5,000 g = 15,000 g', () => {
    const res = calculateOrderShipmentWeight([
      {
        productName: 'Clumping Cat Litter',
        packSizeLabel: '5 kg',
        sku: 'SNC-LITTER-5KG',
        quantity: 3,
        netWeightGrams: 5000,
        shippingWeightGrams: 5000,
      },
    ]);
    expect(res.valid).toBe(true);
    expect(res.finalShipmentWeightGrams).toBe(15000);
    expect(res.finalShipmentWeightKg).toBe(15);
  });

  it('7. Different variants of same product have distinct weights', () => {
    const res = calculateOrderShipmentWeight([
      {
        productName: 'Clumping Cat Litter',
        packSizeLabel: '5 kg',
        sku: 'SNC-LITTER-5KG',
        quantity: 1,
        netWeightGrams: 5000,
        shippingWeightGrams: 5000,
      },
      {
        productName: 'Clumping Cat Litter',
        packSizeLabel: '10 kg',
        sku: 'SNC-LITTER-10KG',
        quantity: 1,
        netWeightGrams: 10000,
        shippingWeightGrams: 10000,
      },
    ]);
    expect(res.valid).toBe(true);
    expect(res.finalShipmentWeightGrams).toBe(15000);
  });

  it('8. Multiple products with different shipping weights -> exact sum', () => {
    const res = calculateOrderShipmentWeight([
      { productName: 'Litter', packSizeLabel: '10 kg', sku: 'A', quantity: 1, shippingWeightGrams: 10000 },
      { productName: 'Spray', packSizeLabel: '250 ml', sku: 'B', quantity: 1, shippingWeightGrams: 270 },
      { productName: 'Wipes', packSizeLabel: '80 wipes', sku: 'C', quantity: 1, shippingWeightGrams: 320 },
      { productName: 'Foam', packSizeLabel: '150 ml', sku: 'D', quantity: 1, shippingWeightGrams: 175 },
    ]);
    expect(res.valid).toBe(true);
    expect(res.finalShipmentWeightGrams).toBe(10765);
  });

  it('9. Packed shipping weight x quantity + outer carton weight (added once per shipment)', () => {
    const res = calculateOrderShipmentWeight(
      [
        {
          productName: 'Shampoo',
          packSizeLabel: '200 ml',
          sku: 'SNC-SHAMPOO-200ML',
          quantity: 2,
          netWeightGrams: 205,
          packagingWeightGrams: 55,
          shippingWeightGrams: 260,
          weightStatus: 'ESTIMATED',
        },
      ],
      150
    );
    expect(res.valid).toBe(true);
    expect(res.totalItemsShippingWeightGrams).toBe(520); // 260 * 2
    expect(res.outerPackagingWeightGrams).toBe(150); // added once per shipment
    expect(res.finalShipmentWeightGrams).toBe(670);
    expect(res.weightStatus).toBe('ESTIMATED');
    expect(res.hasEstimatedWeights).toBe(true);
  });

  it('10. Missing shipping weight never substitutes netWeightGrams or 500 g', () => {
    const res = calculateOrderShipmentWeight([
      {
        productName: 'Test Item',
        packSizeLabel: '10 kg',
        sku: 'TEST-NO-SHIP',
        quantity: 1,
        netWeightGrams: 10000,
        shippingWeightGrams: null,
      },
    ]);
    expect(res.valid).toBe(false);
    expect(res.finalShipmentWeightGrams).toBeNull();
  });

  it('11. Invalid or negative weights rejected by Zod schema & calculator', () => {
    const parsed = adminProductSchema.safeParse({
      body: {
        name: 'Bad Weight Product',
        description: 'Testing negative weight rejection',
        categoryId: 'cat1',
        variants: [
          {
            packSizeLabel: '5 kg',
            weightGrams: -500,
            shippingWeightGrams: 0,
            price: 500,
            stockQuantity: 10,
          },
        ],
      },
    });
    expect(parsed.success).toBe(false);

    const calc = calculateOrderShipmentWeight([
      { productName: 'Neg', packSizeLabel: '1 kg', sku: 'NEG', quantity: 1, shippingWeightGrams: -100 },
    ]);
    expect(calc.valid).toBe(false);
  });

  it('12. OrderItem weight snapshot preserves purchase-time weight even if catalogue changes', () => {
    const v1 = { weightGrams: 10000, shippingWeightGrams: 10600, packagingWeightGrams: 600, weightStatus: 'ESTIMATED' };
    const snap = buildOrderItemWeightSnapshot(v1, 2);
    expect(snap.netWeightGrams).toBe(10000);
    expect(snap.shippingWeightGrams).toBe(10600);
    expect(snap.packagingWeightGrams).toBe(600);
    expect(snap.lineShippingWeightGrams).toBe(21200);
    expect(snap.weightStatus).toBe('ESTIMATED');

    // Mutate catalogue variant later -> snapshot remains unchanged
    v1.shippingWeightGrams = 99999;
    expect(snap.shippingWeightGrams).toBe(10600);
  });

  it('13. Large bulk order & edge cases (empty items, zero qty, 50x 10 kg)', () => {
    expect(calculateOrderShipmentWeight([]).valid).toBe(false);
    expect(
      calculateOrderShipmentWeight([
        { productName: 'Zero', packSizeLabel: '1 kg', sku: 'Z', quantity: 0, shippingWeightGrams: 1000 },
      ]).valid
    ).toBe(false);

    const bulk = calculateOrderShipmentWeight([
      { productName: 'Litter', packSizeLabel: '10 kg', sku: 'BULK', quantity: 50, shippingWeightGrams: 10000 },
    ]);
    expect(bulk.valid).toBe(true);
    expect(bulk.finalShipmentWeightGrams).toBe(500000);
    expect(bulk.finalShipmentWeightKg).toBe(500);
  });
});
