import { PrismaService } from '../../../config/prisma/prisma.service';
import { RefundService } from '../../shared/refund.service';
import { StockService } from '../../shared/stock.service';
import { FeeService } from '../../shared/fee.service';
import { InvoiceCalcService } from '../../shared/invoice-calc.service';
import { ensureShipmentForOrderHelper } from '../../shared/helpers/order-fulfillment.helper';
import { calculateOrderTotals } from '../../orders/helpers/orders-calculation.helper';
import {
  handleIdleTransitionHelper,
  handlePurchasedTransitionHelper,
  handleUnavailableTransitionHelper,
} from './purchase-transitions.helper';
import {
  embedSortingIntoNotes,
  extractSortingFromNotes,
} from './purchase-consolidation.helper';

export function cleanPurchaseData(body: any): any {
  if (!body || typeof body !== 'object') return {};
  const cleaned: any = {};

  const pNum = body.purchase_number ?? body.purchaseNumber;
  if (pNum !== undefined) cleaned.purchase_number = pNum ? String(pNum).trim() : undefined;

  const pDate = body.purchase_date ?? body.purchaseDate;
  if (pDate !== undefined) cleaned.purchase_date = pDate ? new Date(pDate) : new Date();

  const oItemId = body.order_item_id ?? body.orderItemId;
  if (oItemId !== undefined && oItemId !== null) cleaned.order_item_id = Number(oItemId);

  const shopperId = body.shopper_id ?? body.shopperId;
  if (shopperId !== undefined) cleaned.shopper_id = shopperId ? Number(shopperId) : null;

  const periodId = body.period_id ?? body.periodId;
  if (periodId !== undefined && periodId !== null) cleaned.period_id = Number(periodId);

  const productId = body.product_id ?? body.productId;
  if (productId !== undefined) cleaned.product_id = productId ? Number(productId) : null;

  const brand = body.brand_name ?? body.brandName;
  if (brand !== undefined) cleaned.brand_name = brand ? String(brand).trim() : '-';

  if (body.quantity !== undefined) cleaned.quantity = Number(body.quantity || 1);

  const est = body.estimated_price ?? body.estimatedPrice;
  if (est !== undefined) cleaned.estimated_price = Number(est || 0);

  const act = body.actual_price ?? body.actualPrice;
  if (act !== undefined) cleaned.actual_price = Number(act || 0);

  if (body.status !== undefined) cleaned.status = body.status;

  const payMeth = body.payment_method ?? body.paymentMethod;
  if (payMeth !== undefined) cleaned.payment_method = payMeth ? String(payMeth).trim() : null;

  const recUrl =
    body.receipt_url ?? body.receiptUrl ?? body.receipt_photo_url ?? body.receiptPhotoUrl;
  if (recUrl !== undefined) cleaned.receipt_url = recUrl ? String(recUrl).trim() : null;

  if (body.notes !== undefined) cleaned.notes = body.notes ? String(body.notes).trim() : null;

  return cleaned;
}

export async function updateConsolidatedPurchaseHelper(
  prisma: PrismaService,
  refundService: RefundService,
  purchaseNumber: string,
  body: any,
  userId?: number,
  stockService?: StockService,
  feeService?: FeeService,
  invoiceCalcService?: InvoiceCalcService,
) {
  const submittedItemIds = (body.items || [])
    .map((it: any) => Number(it.id || it.purchase_id))
    .filter((id: number) => Boolean(id) && !isNaN(id));
  const submittedOrderItemIds = (body.items || [])
    .map((it: any) => Number(it.order_item_id))
    .filter((id: number) => Boolean(id) && !isNaN(id));

  const primaryRow = await prisma.purchase.findFirst({
    where: { purchase_number: purchaseNumber },
    orderBy: [{ id: 'asc' }],
    select: { id: true, period_id: true },
  });

  const eventScopeWhere = primaryRow?.period_id
    ? { period_id: primaryRow.period_id }
    : { purchase_number: purchaseNumber };

  const hasSubmittedItems = submittedItemIds.length > 0 || submittedOrderItemIds.length > 0;
  const rows =
    body._paginated && !hasSubmittedItems
      ? []
      : await prisma.purchase.findMany({
          where: hasSubmittedItems
            ? {
                OR: [
                  ...(submittedItemIds.length ? [{ id: { in: submittedItemIds } }] : []),
                  ...(submittedOrderItemIds.length ? [{ order_item_id: { in: submittedOrderItemIds } }] : []),
                ],
              }
            : eventScopeWhere,
          select: {
            id: true,
            purchase_number: true,
            batch_number: true,
            purchase_date: true,
            shopper_id: true,
            period_id: true,
            order_item_id: true,
            product_id: true,
            brand_name: true,
            variation: true,
            size: true,
            quantity: true,
            estimated_price: true,
            actual_price: true,
            price_difference: true,
            status: true,
            period: true,
            order_item: {
              include: { order: { include: { customer: true } } },
            },
          },
        });

  const wantsNoteUpdate = body.notes !== undefined || Array.isArray(body.sortingLines);
  let nextSortingLines: any[] = Array.isArray(body.sortingLines) ? body.sortingLines : [];
  let hasBatchSorting = nextSortingLines.length > 0;

  if (wantsNoteUpdate || !Array.isArray(body.sortingLines)) {
    const existingNoteRow = await prisma.purchase.findFirst({
      where: {
        ...eventScopeWhere,
        notes: { not: null },
      },
      orderBy: [{ id: 'asc' }],
      select: { notes: true },
    });
    const extracted = extractSortingFromNotes(existingNoteRow?.notes);
    if (!Array.isArray(body.sortingLines)) {
      nextSortingLines = extracted.sortingLines;
      hasBatchSorting = nextSortingLines.length > 0;
    }
    if (wantsNoteUpdate) {
      const nextCleanNotes = body.notes !== undefined ? body.notes : extracted.cleanNotes;
      const embeddedNotes = embedSortingIntoNotes(nextCleanNotes, nextSortingLines);
      if (primaryRow?.id) {
        await prisma.purchase.update({
          where: { id: primaryRow.id },
          data: { notes: embeddedNotes },
        });
        await prisma.purchase.updateMany({
          where: {
            ...eventScopeWhere,
            id: { not: primaryRow.id },
            notes: { not: null },
          },
          data: { notes: null },
        });
      }
    }
  }

  const commonData: any = {};
  if (body.paymentMethod !== undefined) commonData.payment_method = body.paymentMethod;
  if (body.receiptUrl !== undefined) commonData.receipt_url = body.receiptUrl;
  if (body.shopperId !== undefined) commonData.shopper_id = Number(body.shopperId) || null;

  const purchaseByIdMap = new Map<number, any>();
  const orderItemByIdMap = new Map<number, any>();
  (body.items || []).forEach((it: any) => {
    if (it.id) purchaseByIdMap.set(Number(it.id), it);
    if (it.order_item_id && Number(it.order_item_id) !== Number(it.id)) {
      orderItemByIdMap.set(Number(it.order_item_id), it);
    }
  });

  // Track newly added/updated variants and sizes per product so they are synced to product detail
  const productSpecsMap = new Map<number, { variants: Set<string>; sizes: Set<string>; buyPrices: number[] }>();
  const recordProductSpec = (productId?: number | null, variant?: string | null, size?: string | null, unitPrice?: number) => {
    if (!productId) return;
    if (!productSpecsMap.has(productId)) {
      productSpecsMap.set(productId, { variants: new Set(), sizes: new Set(), buyPrices: [] });
    }
    const spec = productSpecsMap.get(productId)!;
    for (const v of parseProductTagTokens(variant)) {
      if (v && v !== '-' && v.toLowerCase() !== 'default') spec.variants.add(v);
    }
    for (const s of parseProductTagTokens(size)) {
      if (s && s !== '-') spec.sizes.add(s);
    }
    if (unitPrice && unitPrice > 0) spec.buyPrices.push(unitPrice);
  };

  if (Array.isArray(body.newProductSpecs)) {
    for (const sp of body.newProductSpecs) {
      const pid = Number(sp.productId || sp.product_id || 0);
      if (pid > 0) {
        recordProductSpec(pid, sp.variant || sp.variation, sp.size, Number(sp.buyPrice || sp.unitPrice || 0));
      }
    }
  }

  const deferredShipmentOrderIds = new Set<number>();
  const deferredRefreshOrderIds = new Set<number>();
  const touchedProductIds = new Set<number>();

  if (Object.keys(commonData).length > 0) {
    await prisma.purchase.updateMany({
      where: eventScopeWhere,
      data: commonData,
    });
  }

  for (const row of rows) {
    const itInput =
      purchaseByIdMap.get(row.id) ||
      (row.order_item_id ? orderItemByIdMap.get(row.order_item_id) : undefined);
    if (!itInput) continue;
    const explicitDecision = itInput?.decision ? String(itInput.decision).toUpperCase() : undefined;
    const isCancelledToStock = explicitDecision === 'CANCELLED';
    const isRejected =
      explicitDecision === 'REJECTED' ||
      isCancelledToStock ||
      (explicitDecision === undefined &&
        Boolean(itInput?.is_rejected || itInput?.status === 'UNAVAILABLE'));
    const isBought =
      explicitDecision === 'BOUGHT' ||
      (explicitDecision === undefined &&
        itInput?.is_bought !== undefined
        ? Boolean(itInput.is_bought)
        : explicitDecision === undefined && !isRejected && itInput?.status === 'PURCHASED');
    const rawKeptUntil = itInput?.kept_until !== undefined ? itInput.kept_until : itInput?.keptUntil;
    const keptUntilData = rawKeptUntil !== undefined ? (rawKeptUntil ? new Date(rawKeptUntil) : null) : undefined;
    const rawVariation = itInput?.variation !== undefined ? itInput.variation : itInput?.variant;
    const rawSize = itInput?.size !== undefined ? itInput.size : undefined;
    const nextVariation =
      rawVariation !== undefined
        ? (String(rawVariation || '').trim() && String(rawVariation || '').trim() !== 'Default'
            ? String(rawVariation).trim()
            : null)
        : undefined;
    const nextSize =
      rawSize !== undefined
        ? (String(rawSize || '').trim() && String(rawSize || '').trim() !== '-'
            ? String(rawSize).trim()
            : null)
        : undefined;
    const allocatedQty =
      itInput?.allocated_qty !== undefined
        ? Number(itInput.allocated_qty)
        : isRejected
          ? 0
          : row.quantity;
    const unitPrice =
      itInput?.actual_price !== undefined
        ? Number(itInput.actual_price)
        : Number(row.actual_price) / (row.quantity || 1);

    const activeProductId = row.product_id || row.order_item?.product_id || null;
    const varChanged = nextVariation !== undefined && nextVariation !== (row.variation || row.order_item?.variation || null);
    const sizeChanged = nextSize !== undefined && nextSize !== (row.size || row.order_item?.size || null);
    if (varChanged || sizeChanged) {
      recordProductSpec(
        activeProductId,
        varChanged ? nextVariation : null,
        sizeChanged ? nextSize : null,
        unitPrice
      );
    }

    if (activeProductId) touchedProductIds.add(activeProductId);

    const specUpdateData: any = {};
    if (nextVariation !== undefined) specUpdateData.variation = nextVariation;
    if (nextSize !== undefined) specUpdateData.size = nextSize;

    // Handle manual purchase (no order_item_id)
    if (!row.order_item_id || !row.order_item) {
      const targetStatus =
        isRejected || (isBought && allocatedQty <= 0)
          ? 'UNAVAILABLE'
          : isBought
            ? 'PURCHASED'
            : itInput?.status === 'SORTING' || hasBatchSorting || row.status === 'SORTING'
              ? 'SORTING'
              : row.status === 'PURCHASED'
                ? 'PURCHASED'
                : 'WAITING_PURCHASE';
      const nextQty = Math.max(0, allocatedQty || row.quantity);
      const nextActual = targetStatus === 'UNAVAILABLE' ? 0 : unitPrice * (nextQty || row.quantity);
      const est = Number(row.estimated_price);

      await prisma.purchase.update({
        where: { id: row.id },
        data: {
          ...specUpdateData,
          ...(nextQty > 0 ? { quantity: nextQty } : {}),
          status: targetStatus as any,
          actual_price: nextActual,
          price_difference: targetStatus === 'UNAVAILABLE' ? 0 : nextActual - est,
        },
      });

      if (stockService && row.product_id) {
        const existingMovements = await prisma.inventory_movement.findMany({
          where: {
            product_id: row.product_id,
            reference_type: 'PURCHASE',
            reference_id: String(row.id),
          },
          select: { quantity: true },
        });
        const alreadyAddedQty = existingMovements.reduce(
          (sum, m) => sum + Number(m.quantity || 0),
          0
        );
        const newEffectiveQty =
          targetStatus === 'PURCHASED' ? (nextQty || Number(row.quantity || 0)) : 0;
        const delta = newEffectiveQty - alreadyAddedQty;
        if (delta !== 0) {
          await stockService.addStockFromPurchase(
            prisma,
            row.product_id,
            delta,
            userId,
            String(row.id),
            newEffectiveQty > 0
              ? `Stok masuk (${newEffectiveQty} pcs) setelah verifikasi Bought pada pembelian ${purchaseNumber}.`
              : `Reversal stok karena item tidak jadi dibeli (Reject / Idle) pada pembelian ${purchaseNumber}.`,
            'PURCHASE'
          );
        }
      }
      continue;
    }

    const order = row.order_item.order;
    const fromStatus = row.order_item.fulfillment_status;

    // Case 1: Completely Rejected or Cancelled to Stock
    if (isRejected || (isBought && allocatedQty <= 0)) {
      const cancelledActual = isCancelledToStock ? unitPrice * row.quantity : 0;
      const est = Number(row.estimated_price);
      await prisma.purchase.update({
        where: { id: row.id },
        data: {
          ...specUpdateData,
          status: 'UNAVAILABLE',
          actual_price: cancelledActual,
          price_difference: isCancelledToStock ? cancelledActual - est : 0,
        },
      });

      const nextPurchaseNotes = isCancelledToStock ? 'CANCEL_TO_STOCK' : 'REJECTED_NOT_GOT';
      await prisma.order_item.update({
        where: { id: row.order_item_id },
        data: {
          ...specUpdateData,
          purchase_notes: nextPurchaseNotes,
          ...(keptUntilData !== undefined ? { kept_until: keptUntilData } : {}),
        },
      });

      await handleUnavailableTransitionHelper(
        prisma,
        refundService,
        order,
        row.order_item_id,
        fromStatus,
        userId,
        deferredRefreshOrderIds,
      );
      continue;
    }

    // Case 2: Partial Allocation (Shortage) when marked Bought
    if (isBought && allocatedQty > 0 && allocatedQty < row.quantity) {
      const boughtActual = unitPrice * allocatedQty;
      const boughtEst = (Number(row.estimated_price) * allocatedQty) / row.quantity;

      await prisma.purchase.update({
        where: { id: row.id },
        data: {
          ...specUpdateData,
          quantity: allocatedQty,
          status: 'PURCHASED',
          actual_price: boughtActual,
          estimated_price: boughtEst,
          price_difference: boughtActual - boughtEst,
        },
      });

      await prisma.order_item.update({
        where: { id: row.order_item_id },
        data: {
          ...specUpdateData,
          quantity: allocatedQty,
          purchase_notes: null,
          ...(keptUntilData !== undefined ? { kept_until: keptUntilData } : {}),
        },
      });

      // Recalculate order subtotal, service fee, total_bill, and invoice snapshot after quantity reduction
      const freshOrd = await prisma.order.findUnique({
        where: { id: order.id },
        include: { items: true },
      });
      if (freshOrd) {
        const isReseller = freshOrd.service_fee_mode === 'AUTO_RESELLER';
        const isAuto =
          freshOrd.service_fee_mode === 'AUTO' ||
          freshOrd.service_fee_mode === 'AUTO_CUSTOMER' ||
          isReseller;
        let nextServiceFee = Number(freshOrd.service_fee || 0);
        if (isAuto && feeService) {
          const rules = await feeService.getFeeRules(isReseller ? 'RESELLER' : 'CUSTOMER');
          nextServiceFee = feeService.calculateItemsServiceFee(freshOrd.items, rules).fee;
        }
        const recalculated = calculateOrderTotals(
          {
            ...freshOrd,
            service_fee: nextServiceFee,
          },
          freshOrd.items
        );
        await prisma.order.update({
          where: { id: freshOrd.id },
          data: {
            product_subtotal_foreign: recalculated.product_subtotal_foreign,
            product_subtotal_idr: recalculated.product_subtotal_idr,
            service_fee: recalculated.service_fee,
            total_bill: recalculated.total_bill,
            outstanding_amount: Math.max(0, recalculated.total_bill - Number(freshOrd.paid_amount || 0)),
          },
        });
        await prisma.invoice_order.updateMany({
          where: { order_id: freshOrd.id },
          data: { snapshot_amount: recalculated.total_bill },
        });
        if (invoiceCalcService) {
          await invoiceCalcService.refreshPaymentTarget({ order_id: freshOrd.id });
        }
      }

      await handlePurchasedTransitionHelper(
        prisma,
        order,
        row.order_item_id,
        fromStatus,
        userId,
        deferredShipmentOrderIds,
        refundService,
        deferredRefreshOrderIds,
      );
      continue;
    }

    // Case 3: Fully bought (Sorted), or still IDLE (Waiting For Purchase / Purchased after Sorting)
    const rowStatus = isBought
      ? 'PURCHASED'
      : !itInput && row.status === 'PURCHASED'
        ? 'PURCHASED'
        : itInput?.status === 'SORTING' || hasBatchSorting || row.status === 'SORTING'
          ? 'SORTING'
          : 'WAITING_PURCHASE';
    const rowActual = unitPrice * row.quantity;
    const est = Number(row.estimated_price);

    // Skip DB writes if nothing on this row or its linked order_item changed
    const sameStatus = row.status === rowStatus;
    const expectedOiPurchaseStatus =
      rowStatus === 'PURCHASED'
        ? 'PURCHASED'
        : rowStatus === 'SORTING'
          ? 'SORTING'
          : 'WAITING_PURCHASE';
    const orderItemInSync =
      row.order_item.purchase_status === expectedOiPurchaseStatus &&
      (rowStatus === 'PURCHASED'
        ? ['AVAILABLE', 'KEPT', 'READY_TO_SHIP', 'SHIPPED', 'DELIVERED'].includes(fromStatus)
        : rowStatus === 'SORTING'
          ? fromStatus === 'SEARCHING'
          : fromStatus === 'PENDING');
    const samePrice = Math.abs(Number(row.actual_price) - rowActual) < 0.01;
    const sameVar = nextVariation === undefined || (row.variation || null) === nextVariation;
    const sameSize = nextSize === undefined || (row.size || null) === nextSize;
    const prevKept = row.order_item.kept_until ? new Date(row.order_item.kept_until).getTime() : null;
    const nextKept = keptUntilData === undefined ? prevKept : (keptUntilData ? keptUntilData.getTime() : null);
    const sameKept = prevKept === nextKept;
    if (sameStatus && orderItemInSync && samePrice && sameVar && sameSize && sameKept) {
      continue;
    }

    await prisma.purchase.update({
      where: { id: row.id },
      data: {
        ...specUpdateData,
        status: rowStatus as any,
        actual_price: rowActual,
        price_difference: rowActual - est,
      },
    });

    if (rowStatus === 'PURCHASED') {
      await prisma.order_item.update({
        where: { id: row.order_item_id },
        data: {
          ...specUpdateData,
          purchase_notes: null,
          ...(keptUntilData !== undefined ? { kept_until: keptUntilData } : {}),
        },
      });

      await handlePurchasedTransitionHelper(
        prisma,
        order,
        row.order_item_id,
        fromStatus,
        userId,
        deferredShipmentOrderIds,
        refundService,
        deferredRefreshOrderIds,
      );
    } else {
      await prisma.order_item.update({
        where: { id: row.order_item_id },
        data: {
          ...specUpdateData,
          purchase_notes: null,
          ...(keptUntilData !== undefined ? { kept_until: keptUntilData } : {}),
        },
      });

      await handleIdleTransitionHelper(
        prisma,
        refundService,
        order,
        row.order_item_id,
        fromStatus,
        rowStatus as 'SORTING' | 'WAITING_PURCHASE',
        userId,
        deferredRefreshOrderIds,
      );
    }
  }

  if (invoiceCalcService) {
    for (const ordId of deferredRefreshOrderIds) {
      await invoiceCalcService.refreshPaymentTarget({ order_id: ordId });
    }
  }

  for (const ordId of deferredShipmentOrderIds) {
    await ensureShipmentForOrderHelper(prisma, ordId);
  }

  // Sync any newly added variants or sizes back to product detail (products table)
  if (productSpecsMap.size > 0) {
    await mergeProductSpecsMapHelper(prisma, productSpecsMap);
  }

  if (
    stockService &&
    purchaseNumber &&
    (Array.isArray(body.sortingLines) || touchedProductIds.size > 0)
  ) {
    await syncPurchaseSpareStockHelper(
      prisma,
      stockService,
      purchaseNumber,
      userId,
      Array.isArray(body.sortingLines) ? undefined : touchedProductIds
    );
  }

  return rows.length > 0 ? rows[0].id : primaryRow?.id || null;
}

export async function syncPurchaseSpareStockHelper(
  prisma: PrismaService,
  stockService: StockService,
  purchaseNumber: string,
  userId?: number,
  scopeProductIds?: Set<number>
) {
  if (!purchaseNumber) return;

  const noteRow = await prisma.purchase.findFirst({
    where: {
      purchase_number: purchaseNumber,
      notes: { contains: '<!--SORTING_DATA:' },
    },
    orderBy: [{ id: 'asc' }],
    select: { notes: true },
  });

  const sortingLines = extractSortingFromNotes(noteRow?.notes).sortingLines;
  if (sortingLines.length === 0) return;

  const batchRows = await prisma.purchase.findMany({
    where: {
      purchase_number: purchaseNumber,
      ...(scopeProductIds && scopeProductIds.size > 0
        ? {
            OR: [
              { product_id: { in: Array.from(scopeProductIds) } },
              { order_item: { product_id: { in: Array.from(scopeProductIds) } } },
            ],
          }
        : {}),
    },
    select: {
      product_id: true,
      status: true,
      quantity: true,
      order_item_id: true,
      product: { select: { name: true } },
      order_item: {
        select: {
          product_id: true,
          purchase_notes: true,
          manual_product_name: true,
          product: { select: { name: true } },
        },
      },
    },
  });

  if (batchRows.length === 0) return;

  // Map productId -> { sortingActualQty, manualRowPlannedQty, customerAllocatedQty, productName }
  const productMap = new Map<
    number,
    {
      sortingActualQty: number;
      manualRowPlannedQty: number;
      customerAllocatedQty: number;
      productName: string;
    }
  >();

  const nameToProductId = new Map<string, number>();
  for (const r of batchRows) {
    const pid = r.product_id || r.order_item?.product_id || null;
    const pname =
      r.product?.name ||
      r.order_item?.product?.name ||
      r.order_item?.manual_product_name ||
      '';
    if (pid) {
      if (pname) nameToProductId.set(pname.trim().toLowerCase(), pid);
      if (!productMap.has(pid)) {
        productMap.set(pid, {
          sortingActualQty: 0,
          manualRowPlannedQty: 0,
          customerAllocatedQty: 0,
          productName: pname || `Product #${pid}`,
        });
      }
      const entry = productMap.get(pid)!;
      if (!r.order_item_id) {
        // Count the manual stock purchase row quantity regardless of status so that unverified/rejected
        // manual stock purchase rows are NOT accidentally added via PURCHASE_SPARE.
        // Verified Bought manual stock rows are synced directly via reference_type = 'PURCHASE'.
        entry.manualRowPlannedQty += Math.max(0, Number(r.quantity || 0));
      } else {
        const isCancelledToStock =
          r.status === 'UNAVAILABLE' &&
          r.order_item?.purchase_notes === 'CANCEL_TO_STOCK';
        const isRejectedNotGot =
          r.status === 'UNAVAILABLE' &&
          r.order_item?.purchase_notes !== 'CANCEL_TO_STOCK';
        // Both CANCELLED (customer cancelled after item bought) and REJECTED (allocated elsewhere / item not assigned)
        // have 0 units assigned to this customer order, so remaining physical Real Got Qty (sortingActualQty) minus
        // non-rejected/non-cancelled customer items goes to spare stock.
        if (!isCancelledToStock && !isRejectedNotGot) {
          entry.customerAllocatedQty += Math.max(0, Number(r.quantity || 0));
        }
      }
    }
  }

  for (const line of sortingLines) {
    let pid = Number(line.productId || line.product_id || 0) || null;
    if (!pid && line.productName) {
      pid = nameToProductId.get(String(line.productName).trim().toLowerCase()) || null;
    }
    if (!pid) continue;
    if (scopeProductIds && scopeProductIds.size > 0 && !scopeProductIds.has(pid)) continue;
    if (!productMap.has(pid)) {
      productMap.set(pid, {
        sortingActualQty: 0,
        manualRowPlannedQty: 0,
        customerAllocatedQty: 0,
        productName: String(line.productName || `Product #${pid}`),
      });
    }
    const entry = productMap.get(pid)!;
    entry.sortingActualQty += Math.max(0, Number(line.actualQty || 0));
  }

  const scopedProdIds = Array.from(productMap.keys());
  if (scopedProdIds.length === 0) return;

  const spareGrouped = await prisma.inventory_movement.groupBy({
    by: ['product_id'],
    where: {
      product_id: { in: scopedProdIds },
      reference_type: 'PURCHASE_SPARE',
      reference_id: { startsWith: `${purchaseNumber}:` },
    },
    _sum: { quantity: true },
  });
  const existingSpareMap = new Map<number, number>(
    spareGrouped.map((g) => [g.product_id, Number(g._sum.quantity || 0)])
  );

  for (const [productId, stats] of productMap.entries()) {
    const desiredSpareStock = Math.max(
      0,
      stats.sortingActualQty - stats.manualRowPlannedQty - stats.customerAllocatedQty
    );
    const refId = `${purchaseNumber}:${productId}`;
    const alreadyAddedSpare = existingSpareMap.get(productId) ?? 0;
    const delta = desiredSpareStock - alreadyAddedSpare;
    if (delta !== 0) {
      await stockService.addStockFromPurchase(
        prisma,
        productId,
        delta,
        userId,
        refId,
        `Stok cadangan (spare ${desiredSpareStock} pcs) dari pembelian ${purchaseNumber}.`,
        'PURCHASE_SPARE'
      );
    }
  }
}

function parseProductTagTokens(raw?: string | null): string[] {
  return raw
    ? String(raw)
        .split(/[,;\n]/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
}

function dedupeTagList(raw?: string | null): { list: string[]; lowerSet: Set<string> } {
  const list: string[] = [];
  const lowerSet = new Set<string>();
  for (const tag of parseProductTagTokens(raw)) {
    const lower = tag.toLowerCase();
    if (!lowerSet.has(lower)) {
      lowerSet.add(lower);
      list.push(tag);
    }
  }
  return { list, lowerSet };
}

async function mergeProductSpecsMapHelper(
  prisma: PrismaService,
  productSpecsMap: Map<number, { variants: Set<string>; sizes: Set<string> }>
) {
  for (const [productId, spec] of productSpecsMap.entries()) {
    const existingProduct = await prisma.product.findUnique({
      where: { id: productId },
    });
    if (!existingProduct) continue;

    const { list: existingVariants, lowerSet: lowerExistingVars } = dedupeTagList(existingProduct.variant);
    const { list: existingSizes, lowerSet: lowerExistingSizes } = dedupeTagList(existingProduct.size);

    let hasChanges = false;
    for (const v of spec.variants) {
      if (!lowerExistingVars.has(v.toLowerCase())) {
        existingVariants.push(v);
        lowerExistingVars.add(v.toLowerCase());
        hasChanges = true;
      }
    }
    for (const s of spec.sizes) {
      if (!lowerExistingSizes.has(s.toLowerCase())) {
        existingSizes.push(s);
        lowerExistingSizes.add(s.toLowerCase());
        hasChanges = true;
      }
    }

    if (hasChanges) {
      await prisma.product.update({
        where: { id: productId },
        data: {
          variant: existingVariants.length > 0 ? existingVariants.join(', ') : existingProduct.variant,
          size: existingSizes.length > 0 ? existingSizes.join(', ') : existingProduct.size,
        },
      });
    }
  }
}

export async function syncNewProductSpecsHelper(
  prisma: PrismaService,
  newProductSpecs: any[] = []
) {
  if (!Array.isArray(newProductSpecs) || newProductSpecs.length === 0) return;

  const productSpecsMap = new Map<number, { variants: Set<string>; sizes: Set<string> }>();
  for (const sp of newProductSpecs) {
    const pid = Number(sp?.productId || sp?.product_id || 0);
    if (!pid) continue;
    if (!productSpecsMap.has(pid)) {
      productSpecsMap.set(pid, { variants: new Set(), sizes: new Set() });
    }
    const spec = productSpecsMap.get(pid)!;
    for (const v of parseProductTagTokens(sp?.variant || sp?.variation)) {
      if (v && v !== '-' && v.toLowerCase() !== 'default') spec.variants.add(v);
    }
    for (const s of parseProductTagTokens(sp?.size)) {
      if (s && s !== '-') spec.sizes.add(s);
    }
  }

  if (productSpecsMap.size > 0) {
    await mergeProductSpecsMapHelper(prisma, productSpecsMap);
  }
}
