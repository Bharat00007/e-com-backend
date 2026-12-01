import { prisma } from '../src/config/prisma';

async function main() {
  console.log('=== ALL PRODUCT VARIANTS ===');
  const allVariants = await prisma.productVariant.findMany({
    select: {
      id: true,
      sku: true,
      price: true,
      salePrice: true,
      product: { select: { name: true } },
    },
  });
  console.table(
    allVariants.map((v) => ({
      sku: v.sku,
      name: v.product.name,
      price: v.price,
      salePrice: v.salePrice,
    }))
  );

  console.log('=== ALL ORDERS RECONCILIATION ===');
  const allOrders = await prisma.order.findMany({
    select: {
      id: true,
      orderNumber: true,
      status: true,
      paymentMethod: true,
      paymentStatus: true,
      subtotalAmount: true,
      shippingCharge: true,
      couponDiscount: true,
      subscriptionDiscount: true,
      totalAmount: true,
      createdAt: true,
      items: {
        select: {
          productName: true,
          unitPrice: true,
          quantity: true,
          lineTotal: true,
        },
      },
      payments: {
        select: {
          id: true,
          amount: true,
          status: true,
          provider: true,
          paidAt: true,
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  console.log(`Total orders found: ${allOrders.length}`);
  let corruptedCount = 0;
  for (const o of allOrders) {
    const sumLineTotal = o.items.reduce((s, it) => s + it.lineTotal, 0);
    const expectedTotal = o.subtotalAmount + o.shippingCharge - o.couponDiscount - o.subscriptionDiscount;
    const itemsMatchSubtotal = o.items.length === 0 || sumLineTotal === o.subtotalAmount;
    const totalMatchesMath = o.totalAmount === expectedTotal;
    const ok = itemsMatchSubtotal && totalMatchesMath;
    if (!ok) corruptedCount++;

    console.log(
      `Order #${o.orderNumber}: total=${o.totalAmount}, sub=${o.subtotalAmount}, ship=${o.shippingCharge}, disc=${o.couponDiscount}, subDisc=${o.subscriptionDiscount}, itemsSum=${sumLineTotal}, itemsCount=${o.items.length}, status=${o.status}, payMethod=${o.paymentMethod}, payStatus=${o.paymentStatus}, paymentsCount=${o.payments.length}, validMath=${ok}`
    );
  }
  console.log(`Summary: total=${allOrders.length}, corrupted=${corruptedCount}`);

  console.log('=== COUPONS ===');
  const coupons = await prisma.coupon.findMany();
  console.table(
    coupons.map((c) => ({
      code: c.code,
      type: c.discountType,
      value: c.discountValue,
      minOrder: c.minOrderValue,
      maxCap: c.maxDiscountCap,
      used: c.usedCount,
      limit: c.usageLimit,
      active: c.isActive,
    }))
  );

  console.log('=== ALL PAYMENTS ===');
  const payments = await prisma.payment.findMany();
  console.table(
    payments.map((p) => ({
      id: p.id,
      orderId: p.orderId,
      amount: p.amount,
      currency: p.currency,
      status: p.status,
      provider: p.provider,
      paidAt: p.paidAt,
    }))
  );
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
