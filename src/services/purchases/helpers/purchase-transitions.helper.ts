import { PrismaService } from '../../../config/prisma/prisma.service';
import { RefundService } from '../../shared/refund.service';
import { ensureShipmentForOrderHelper } from '../../shared/helpers/order-fulfillment.helper';

export async function handlePurchasedTransitionHelper(
  prisma: PrismaService,
  order: any,
  order_item_id: number,
  from_status: any,
  user_id?: number,
  deferredShipmentOrderIds?: Set<number>,
  refundService?: RefundService,
  deferredRefreshOrderIds?: Set<number>,
) {
  const currentItem = await prisma.order_item.findUnique({
    where: { id: order_item_id },
    select: { kept_until: true },
  });
  const isKept = Boolean(currentItem?.kept_until);
  const targetFulfillmentStatus = isKept ? 'KEPT' : 'AVAILABLE';

  await prisma.order_item.update({
    where: { id: order_item_id },
    data: {
      purchase_status: 'PURCHASED',
      fulfillment_status: targetFulfillmentStatus as any,
      status_updated_at: new Date(),
    },
  });

  await prisma.item_status_history.create({
    data: {
      order_item_id,
      from_status,
      to_status: targetFulfillmentStatus as any,
      notes: isKept
        ? 'Status pembelian diubah menjadi Sudah Dibeli & Dititip Simpan (KEPT).'
        : 'Status pembelian diubah menjadi Sudah Dibeli (PURCHASED).',
      user_id,
    },
  });

  if (refundService && from_status === 'UNAVAILABLE') {
    await refundService.removeUnavailableItemRefund(order_item_id);
    deferredRefreshOrderIds?.add(order.id);
  }

  const pendingItems = await prisma.order_item.count({
    where: {
      order_id: order.id,
      fulfillment_status: {
        notIn: ['AVAILABLE', 'KEPT', 'READY_TO_SHIP', 'SHIPPED', 'DELIVERED', 'UNAVAILABLE'],
      },
    },
  });

  if (pendingItems === 0) {
    const freshOrder = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { customer: true, shipments: true, items: true },
    });

    const activeItems = (freshOrder.items || []).filter(
      (i) => i.fulfillment_status !== 'UNAVAILABLE'
    );
    const allKept =
      activeItems.length > 0 &&
      activeItems.every((i) => i.fulfillment_status === 'KEPT');

    const isPartial = Number(freshOrder.outstanding_amount) > 0;
    if (isPartial) {
      await prisma.order.update({
        where: { id: freshOrder.id },
        data: { status: 'WAITING_SETTLEMENT' },
      });
    } else if (!allKept) {
      await prisma.order.update({
        where: { id: freshOrder.id },
        data: { status: 'READY_TO_SHIP' },
      });
    }

    // Ensure shipment is created/bundled for fully paid order (deferred if batching)
    if (deferredShipmentOrderIds) {
      deferredShipmentOrderIds.add(freshOrder.id);
    } else {
      await ensureShipmentForOrderHelper(prisma, freshOrder.id);
    }
  }
}

export async function handleUnavailableTransitionHelper(
  prisma: PrismaService,
  refundService: RefundService,
  order: any,
  order_item_id: number,
  from_status: any,
  user_id?: number
) {
  await prisma.order_item.update({
    where: { id: order_item_id },
    data: {
      purchase_status: 'UNAVAILABLE',
      fulfillment_status: 'UNAVAILABLE',
      status_updated_at: new Date(),
    },
  });

  await prisma.item_status_history.create({
    data: {
      order_item_id,
      from_status,
      to_status: 'UNAVAILABLE',
      notes: 'Status pembelian diubah menjadi Tidak Tersedia (UNAVAILABLE).',
      user_id,
    },
  });

  // Check invoice_order first: only create refund if customer has already paid DP
  const freshOrder = await prisma.order.findUnique({
    where: { id: order.id },
    include: {
      invoice_links: {
        include: {
          invoice: {
            include: {
              payments: { where: { status: 'VERIFIED', deleted_at: null } },
            },
          },
        },
      },
      payments: { where: { status: 'VERIFIED', deleted_at: null } },
    },
  });

  const activeInvoiceLink = (freshOrder?.invoice_links || []).find(
    (l) => l.invoice && !l.invoice.deleted_at && l.invoice.status !== 'CANCELLED'
  );
  const linkedInvoice = activeInvoiceLink?.invoice;
  const invoicePaid = linkedInvoice
    ? Number(linkedInvoice.paid_amount || 0) + Number(linkedInvoice.deposit_amount || 0)
    : 0;
  const verifiedInvoicePayments = (linkedInvoice?.payments || []).reduce(
    (sum, p) => sum + Number(p.amount || 0),
    0
  );
  const verifiedOrderPayments = (freshOrder?.payments || []).reduce(
    (sum, p) => sum + Number(p.amount || 0),
    0
  );
  const orderPaid = Number(freshOrder?.paid_amount || 0);
  const hasCustomerPaidDp =
    Boolean(linkedInvoice) &&
    (invoicePaid > 0 || verifiedInvoicePayments > 0 || verifiedOrderPayments > 0) &&
    orderPaid > 0 &&
    !['NEW', 'WAITING_DP'].includes(freshOrder?.status || '');

  if (hasCustomerPaidDp) {
    await refundService.ensureUnavailableItemRefund(order_item_id);
  } else {
    await refundService.removeUnavailableItemRefund(order_item_id);
  }

  const totalItems = await prisma.order_item.count({ where: { order_id: order.id } });
  const unavailableCount = await prisma.order_item.count({
    where: { order_id: order.id, fulfillment_status: 'UNAVAILABLE' },
  });

  if (totalItems > 0 && totalItems === unavailableCount) {
    await prisma.order.update({
      where: { id: order.id },
      data: { status: 'UNAVAILABLE' },
    });
  }
}

export async function handleIdleTransitionHelper(
  prisma: PrismaService,
  refundService: RefundService,
  order: any,
  order_item_id: number,
  from_status: any,
  purchaseRowStatus: 'SORTING' | 'WAITING_PURCHASE',
  user_id?: number,
  deferredRefreshOrderIds?: Set<number>,
) {
  const nextPurchaseStatus =
    purchaseRowStatus === 'SORTING' ? 'SORTING' : 'WAITING_PURCHASE';
  const nextFulfillmentStatus =
    purchaseRowStatus === 'SORTING' ? 'SEARCHING' : 'PENDING';

  await prisma.order_item.update({
    where: { id: order_item_id },
    data: {
      purchase_status: nextPurchaseStatus as any,
      fulfillment_status: nextFulfillmentStatus as any,
      status_updated_at: new Date(),
    },
  });

  if (from_status !== nextFulfillmentStatus) {
    await prisma.item_status_history.create({
      data: {
        order_item_id,
        from_status,
        to_status: nextFulfillmentStatus as any,
        notes: `Status pembelian dikembalikan mengikuti status purchase (${purchaseRowStatus}).`,
        user_id,
      },
    });
  }

  if (from_status === 'UNAVAILABLE') {
    await refundService.removeUnavailableItemRefund(order_item_id);
    if (order?.status === 'UNAVAILABLE') {
      await prisma.order.update({
        where: { id: order.id },
        data: {
          status: Number(order.paid_amount || 0) > 0 ? 'DP_RECEIVED' : 'WAITING_PURCHASE',
        },
      });
    }
    deferredRefreshOrderIds?.add(order.id);
  }
}
