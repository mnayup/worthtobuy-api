import { PrismaService } from '../../../config/prisma/prisma.service';
import {
  FeeRule,
  normaliseRules,
  calculateItemsServiceFeeFromRules,
  allocateOrderItemJastipFees,
} from '../fee.service';
import { calculateOrderTotals } from '../../orders/helpers/orders-calculation.helper';

export interface FeeRulesBundle {
  customer: FeeRule[];
  reseller: FeeRule[];
}

export async function loadFeeRulesBundle(
  prisma: PrismaService,
): Promise<FeeRulesBundle> {
  const settings = await prisma.setting.findMany({
    where: { key: { in: ['feeRules', 'feeRulesReseller'] } },
  });
  const map = Object.fromEntries(settings.map((s) => [s.key, s.value]));
  const customer = normaliseRules(map.feeRules);
  const reseller = map.feeRulesReseller
    ? normaliseRules(map.feeRulesReseller)
    : customer;
  return { customer, reseller };
}

function isOrderAllUnavailable(order: any): boolean {
  if (!order) return false;
  if (order.status === 'UNAVAILABLE') return true;
  const items: any[] = order.items || [];
  return (
    items.length > 0 &&
    items.every(
      (it) =>
        (it.fulfillment_status || it.fulfillmentStatus) === 'UNAVAILABLE',
    )
  );
}

function isAutoFeeMode(mode?: string | null): boolean {
  const m = String(mode || 'AUTO');
  return m === 'AUTO' || m === 'AUTO_CUSTOMER' || m === 'AUTO_RESELLER';
}

/**
 * Recalculates an order's product subtotal, service_fee (for auto modes), total_bill,
 * and invoice_order snapshot_amount based on active (non-UNAVAILABLE) items.
 * Preserves historical settled invoices that already have a PAID UNAVAILABLE_ITEM refund.
 */
export async function recalculateOrderTotalsForActiveItems(
  prisma: PrismaService,
  orderId: number,
  rulesCache?: FeeRulesBundle,
): Promise<{ updated: boolean; skipped?: boolean }> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      items: true,
      invoice_links: {
        include: {
          invoice: {
            include: {
              refunds: {
                where: {
                  deleted_at: null,
                  source: 'UNAVAILABLE_ITEM',
                  status: 'PAID',
                },
                select: { id: true },
              },
            },
          },
        },
      },
    },
  });
  if (!order || order.deleted_at) {
    return { updated: false, skipped: true };
  }

  // Do not retroactively alter historical orders whose UNAVAILABLE_ITEM refund was already PAID.
  const hasPaidUnavailRefund = (order.invoice_links || []).some(
    (link) =>
      link.invoice &&
      !link.invoice.deleted_at &&
      (link.invoice.refunds || []).length > 0,
  );
  if (hasPaidUnavailRefund) {
    return { updated: false, skipped: true };
  }

  const rulesBundle = rulesCache || (await loadFeeRulesBundle(prisma));
  const isReseller = order.service_fee_mode === 'AUTO_RESELLER';
  const isAuto = isAutoFeeMode(order.service_fee_mode);
  const rules = isReseller ? rulesBundle.reseller : rulesBundle.customer;

  const orderUnavailable = isOrderAllUnavailable(order);
  const items = order.items || [];
  let nextServiceFee: number;
  if (isAuto) {
    nextServiceFee = calculateItemsServiceFeeFromRules(items, rules).fee;
  } else {
    const allocatedManualFees = allocateOrderItemJastipFees(
      items,
      Number(order.service_fee || 0),
      rules,
      orderUnavailable,
      false,
    );
    nextServiceFee = allocatedManualFees.reduce((s, f) => s + f, 0);
  }

  const recalculated = calculateOrderTotals(
    {
      ...order,
      service_fee: nextServiceFee,
    },
    items,
  );

  const curSub = Number(order.product_subtotal_idr || 0);
  const curFee = Number(order.service_fee || 0);
  const curBill = Number(order.total_bill || 0);
  const nextSub = recalculated.product_subtotal_idr;
  const nextFee = isAuto ? recalculated.service_fee : curFee;
  const nextBill = recalculated.total_bill;

  const orderChanged =
    Math.abs(curSub - nextSub) > 0.01 ||
    Math.abs(curFee - nextFee) > 0.01 ||
    Math.abs(curBill - nextBill) > 0.01;

  if (orderChanged) {
    await prisma.order.update({
      where: { id: order.id },
      data: {
        product_subtotal_foreign: recalculated.product_subtotal_foreign,
        product_subtotal_idr: nextSub,
        ...(isAuto ? { service_fee: nextFee } : {}),
        total_bill: nextBill,
        outstanding_amount: Math.max(0, nextBill - Number(order.paid_amount || 0)),
      },
    });
  }

  // Keep snapshot_amount synced for non-settled snapshots
  await prisma.invoice_order.updateMany({
    where: {
      order_id: order.id,
      snapshot_amount: { not: nextBill },
    },
    data: { snapshot_amount: nextBill },
  });

  return { updated: orderChanged };
}

function extractOrderAdditionalFees(order: any): Array<{ name: string; amount: number }> {
  const result: Array<{ name: string; amount: number }> = [];
  const raw = order?.additional_fees ?? order?.additionalFees;
  if (Array.isArray(raw)) {
    for (const f of raw) {
      const name = f.type === 'Other' ? (f.customName || 'Other Fee') : String(f.type || 'Other Fee');
      const amount = Number(f.amount || 0);
      if (amount > 0) {
        const existing = result.find((x) => x.name === name);
        if (existing) existing.amount += amount;
        else result.push({ name, amount });
      }
    }
  } else if (Number(order?.additional_fee ?? order?.additionalFee ?? 0) > 0) {
    result.push({
      name: 'Additional Surcharge',
      amount: Number(order?.additional_fee ?? order?.additionalFee ?? 0),
    });
  }
  return result;
}

/**
 * Enriches an invoice response payload with authoritative backend calculations:
 * - Per-item Jastip fee allocation, unit price, subtotal, line total, and unavailable flags
 * - Per-order active service fee, shipping, additional fees, discount
 * - Invoice-level `calculated_summary` (product_subtotal, service_fee, shipping, additional_fees,
 *   discount, total_bill, net_bill, paid_deductible_refunds, gross_paid, paid_amount,
 *   outstanding_amount, overpayment_amount, deposit_used, is_dp_scheme, dp_percent, dp_amount,
 *   settlement_remaining, current_stage)
 */
export async function enrichInvoiceWithCalculations<T extends Record<string, any>>(
  prisma: PrismaService,
  invoice: T,
  rulesCache?: FeeRulesBundle,
): Promise<T> {
  if (!invoice) return invoice;
  const rulesBundle = rulesCache || (await loadFeeRulesBundle(prisma));

  const hasPaidUnavailRefund = (invoice.refunds || []).some(
    (r: any) =>
      !r.deleted_at &&
      r.status === 'PAID' &&
      String(r.source || '').toUpperCase() === 'UNAVAILABLE_ITEM',
  );

  let totalServiceFee = 0;
  let totalShipping = 0;
  let totalDiscount = 0;
  const allAdditionalFees: Array<{ name: string; amount: number }> = [];

  for (const link of invoice.orders || []) {
    const order = link.order;
    if (!order) continue;

    const orderUnavailable = isOrderAllUnavailable(order);
    const items: any[] = order.items || [];
    const feeMode = order.service_fee_mode || order.serviceFeeMode || 'AUTO';
    const isReseller = feeMode === 'AUTO_RESELLER';
    const isAuto = isAutoFeeMode(feeMode);
    const rules = isReseller ? rulesBundle.reseller : rulesBundle.customer;
    const rawOrderServiceFee = orderUnavailable
      ? 0
      : Number(order.service_fee ?? order.serviceFee ?? 0);

    const allocatedFees = allocateOrderItemJastipFees(
      items,
      rawOrderServiceFee,
      rules,
      orderUnavailable,
      isAuto,
    );

    let orderActiveServiceFee = 0;
    items.forEach((it, idx) => {
      const isRowUnavail =
        orderUnavailable ||
        (it.fulfillment_status || it.fulfillmentStatus) === 'UNAVAILABLE';
      const qty = Math.max(1, Number(it.quantity || 1));
      const unitPrice = Number(
        it.unit_price_foreign ??
          it.unitPriceForeign ??
          it.target_price_idr ??
          it.targetPriceIdr ??
          0,
      );
      const subtotal = isRowUnavail ? 0 : unitPrice * qty;
      const jastipFee = isRowUnavail ? 0 : (allocatedFees[idx] || 0);
      orderActiveServiceFee += jastipFee;

      it.is_unavailable = isRowUnavail;
      it.calculated_unit_price = unitPrice;
      it.calculated_subtotal = subtotal;
      it.calculated_jastip_fee = jastipFee;
      it.calculated_line_total = subtotal + jastipFee;
    });

    const orderShipping = orderUnavailable
      ? 0
      : Number(
          order.customer_shipping ??
            order.customerShipping ??
            order.local_shipping ??
            order.localShipping ??
            0,
        );
    const orderAdditionalFees = orderUnavailable
      ? []
      : extractOrderAdditionalFees(order);
    const orderDiscount = orderUnavailable ? 0 : Number(order.discount ?? 0);

    order.is_unavailable = orderUnavailable;
    order.calculated_service_fee = orderActiveServiceFee;
    order.calculated_shipping = orderShipping;
    order.calculated_additional_fees = orderAdditionalFees;
    order.calculated_discount = orderDiscount;

    totalServiceFee += hasPaidUnavailRefund
      ? (isAuto ? orderActiveServiceFee : rawOrderServiceFee)
      : orderActiveServiceFee;
    totalShipping += orderShipping;
    totalDiscount += orderDiscount;

    for (const af of orderAdditionalFees) {
      const existing = allAdditionalFees.find((x) => x.name === af.name);
      if (existing) existing.amount += af.amount;
      else allAdditionalFees.push({ ...af });
    }
  }

  const totalAdditionalFee = allAdditionalFees.reduce((s, f) => s + f.amount, 0);
  const totalBill = Number(invoice.total_bill ?? invoice.totalBill ?? 0);
  const paidAmount = Number(invoice.paid_amount ?? invoice.paidAmount ?? 0);
  const outstandingAmount = Number(
    invoice.outstanding_amount ?? invoice.outstandingAmount ?? 0,
  );
  const overpaymentAmount = Number(
    invoice.overpayment_amount ?? invoice.overpaymentAmount ?? 0,
  );
  const depositUsed = Number(invoice.deposit_amount ?? invoice.depositAmount ?? 0);

  const paidDeductibleRefunds = (invoice.refunds || [])
    .filter(
      (r: any) =>
        !r.deleted_at &&
        r.status === 'PAID' &&
        ['MANUAL', 'OVERPAYMENT'].includes(String(r.source || '').toUpperCase()),
    )
    .reduce((sum: number, r: any) => sum + Number(r.amount || 0), 0);

  const grossPaid = paidAmount + paidDeductibleRefunds;
  const rawDpAmount = Number(invoice.dp_amount ?? invoice.dpAmount ?? 0);
  const dpPercent = Number(invoice.dp_percent ?? invoice.dpPercent ?? 50);
  const isDpScheme =
    invoice.billing_model === 'DP' ||
    invoice.billingModel === 'DP' ||
    rawDpAmount > 0;
  const dpAmount = isDpScheme
    ? rawDpAmount > 0 && !invoice.dp_percent && !invoice.dpPercent
      ? rawDpAmount
      : Math.round((totalBill * dpPercent) / 100)
    : 0;

  let currentStage: 'DP' | 'SETTLEMENT' | 'PAID' | 'FULL_UNPAID' = 'FULL_UNPAID';
  if ((outstandingAmount <= 0 && paidAmount > 0) || invoice.status === 'PAID') {
    currentStage = 'PAID';
  } else if (isDpScheme) {
    currentStage = paidAmount > 0 ? 'SETTLEMENT' : 'DP';
  } else if (paidAmount > 0) {
    currentStage = 'SETTLEMENT';
  }

  const productSubtotal = Math.max(
    0,
    totalBill - totalServiceFee - totalShipping - totalAdditionalFee + totalDiscount,
  );

  (invoice as any).calculated_summary = {
    total_bill: totalBill,
    paid_amount: paidAmount,
    outstanding_amount: outstandingAmount,
    overpayment_amount: overpaymentAmount,
    deposit_used: depositUsed,
    net_bill: Math.max(0, totalBill - depositUsed),
    paid_deductible_refunds: paidDeductibleRefunds,
    gross_paid: grossPaid,
    is_dp_scheme: isDpScheme,
    dp_percent: dpPercent,
    dp_amount: dpAmount,
    settlement_remaining: Math.max(0, totalBill - dpAmount - depositUsed),
    current_stage: currentStage,
    product_subtotal: productSubtotal,
    service_fee: totalServiceFee,
    shipping: totalShipping,
    additional_fees: allAdditionalFees,
    total_additional_fee: totalAdditionalFee,
    discount: totalDiscount,
  };

  return invoice;
}
