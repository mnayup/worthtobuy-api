import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../config/prisma/prisma.service';

export type FeeRule = {
  id: string;
  label: string;
  min: number;
  max: number | null;
  type: 'FIXED' | 'PERCENT';
  value: number;
  active?: boolean;
};

export const DEFAULT_FEE_RULES: FeeRule[] = [
  { id: 'fee-01', label: '≤ Rp10.000', min: 0, max: 10_000, type: 'FIXED', value: 3_000, active: true },
  { id: 'fee-02', label: 'Rp10.001 – Rp49.000', min: 10_001, max: 49_000, type: 'FIXED', value: 6_000, active: true },
  { id: 'fee-03', label: 'Rp49.001 – Rp99.000', min: 49_001, max: 99_000, type: 'FIXED', value: 10_000, active: true },
  { id: 'fee-04', label: 'Rp99.001 – Rp199.000', min: 99_001, max: 199_000, type: 'FIXED', value: 15_000, active: true },
  { id: 'fee-05', label: 'Rp199.001 – Rp299.000', min: 199_001, max: 299_000, type: 'FIXED', value: 20_000, active: true },
  { id: 'fee-06', label: 'Rp299.001 – Rp399.000', min: 299_001, max: 399_000, type: 'FIXED', value: 25_000, active: true },
  { id: 'fee-07', label: 'Rp399.001 – Rp499.000', min: 399_001, max: 499_000, type: 'FIXED', value: 30_000, active: true },
  { id: 'fee-08', label: 'Rp499.001 – Rp599.000', min: 499_001, max: 599_000, type: 'FIXED', value: 35_000, active: true },
  { id: 'fee-09', label: 'Rp599.001 – Rp699.000', min: 599_001, max: 699_000, type: 'FIXED', value: 40_000, active: true },
  { id: 'fee-10', label: '> Rp699.000', min: 699_001, max: null, type: 'PERCENT', value: 7, active: true },
];

export function normaliseRules(value: unknown): FeeRule[] {
  if (!Array.isArray(value)) return DEFAULT_FEE_RULES;
  const rules = value
    .map((rule: any, index) => ({
      id: String(rule?.id || `fee-${String(index + 1).padStart(2, '0')}`),
      label: String(rule?.label || ''),
      min: Math.max(0, Number(rule?.min || 0)),
      max: rule?.max === null || rule?.max === '' || rule?.max === undefined ? null : Math.max(0, Number(rule.max)),
      type: rule?.type === 'PERCENT' ? ('PERCENT' as const) : ('FIXED' as const),
      value: Math.max(0, Number(rule?.value || 0)),
      active: rule?.active !== false,
    }))
    .filter(rule => Number.isFinite(rule.min) && Number.isFinite(rule.value))
    .sort((a, b) => a.min - b.min);
  return rules.length ? rules : DEFAULT_FEE_RULES;
}

export function calculateServiceFeeFromRules(amount: number, rules: FeeRule[]) {
  const safeAmount = Math.max(0, Number(amount || 0));
  const activeRules = rules.filter(rule => rule.active !== false).sort((a, b) => a.min - b.min);
  const matched =
    activeRules.find(rule => safeAmount >= rule.min && (rule.max === null || safeAmount <= rule.max)) ||
    activeRules[activeRules.length - 1] ||
    DEFAULT_FEE_RULES[0];
  const fee = matched.type === 'PERCENT' ? safeAmount * (matched.value / 100) : matched.value;
  return { fee: Math.round(fee), rule: matched };
}

export function calculateItemsServiceFeeFromRules(
  items: Array<Record<string, any>>,
  rules: FeeRule[],
) {
  let totalFee = 0;
  const itemBreakdown: Array<{
    unitPrice: number;
    quantity: number;
    unitFee: number;
    totalFee: number;
    rule: FeeRule;
    isUnavailable: boolean;
  }> = [];

  for (const item of items) {
    const isUnavailable =
      (item.fulfillment_status || item.fulfillmentStatus) === 'UNAVAILABLE';
    const unitPrice = Number(
      item.unit_price_foreign ??
      item.unitPriceForeign ??
      item.target_price_idr ??
      item.targetPriceIdr ??
      item.price ??
      0
    );
    const qty = Math.max(1, Number(item.quantity || 1));
    const { fee: unitFee, rule } = calculateServiceFeeFromRules(unitPrice, rules);
    const subtotalFee = isUnavailable ? 0 : unitFee * qty;
    totalFee += subtotalFee;
    itemBreakdown.push({
      unitPrice,
      quantity: qty,
      unitFee: isUnavailable ? 0 : unitFee,
      totalFee: subtotalFee,
      rule,
      isUnavailable,
    });
  }

  return {
    fee: Math.round(totalFee),
    itemBreakdown,
  };
}

/**
 * Allocates an order's service_fee across its items without shifting
 * UNAVAILABLE items' Jastip fee share onto sibling active items.
 */
export function allocateOrderItemJastipFees(
  items: Array<Record<string, any>>,
  orderServiceFee: number,
  rules: FeeRule[],
  isOrderUnavailable = false,
  isAutoFee = true,
): number[] {
  if (isOrderUnavailable || orderServiceFee <= 0 || items.length === 0) {
    return items.map(() => 0);
  }

  const rawAutoFees = items.map((it) => {
    const unitPrice = Number(
      it.unit_price_foreign ??
      it.unitPriceForeign ??
      it.target_price_idr ??
      it.targetPriceIdr ??
      it.price ??
      0,
    );
    const qty = Math.max(1, Number(it.quantity || 1));
    return calculateServiceFeeFromRules(unitPrice, rules).fee * qty;
  });

  const isRowUnavailList = items.map(
    (it) =>
      isOrderUnavailable ||
      (it.fulfillment_status || it.fulfillmentStatus) === 'UNAVAILABLE',
  );

  const sumAllRaw = rawAutoFees.reduce((s, f) => s + f, 0);
  const sumActiveRaw = rawAutoFees.reduce(
    (s, f, idx) => (isRowUnavailList[idx] ? s : s + f),
    0,
  );
  const firstActiveIdx = isRowUnavailList.findIndex((u) => !u);
  if (firstActiveIdx === -1) {
    return items.map(() => 0);
  }

  // If the order's DB service_fee still includes unavailable items (legacy un-recalculated
  // AUTO order or MANUAL fee), scale against sumAllRaw so unavailable items keep their
  // theoretical denominator and never inflate sibling active items' Jastip fees.
  const isLegacyUnreducedAuto =
    isAutoFee &&
    sumAllRaw !== sumActiveRaw &&
    Math.abs(orderServiceFee - sumAllRaw) <= 1;
  const useAllRawDenominator =
    sumAllRaw > 0 && (!isAutoFee || isLegacyUnreducedAuto);

  const denominator = useAllRawDenominator ? sumAllRaw : sumActiveRaw;

  return items.map((_it, idx) => {
    if (isRowUnavailList[idx]) return 0;
    if (denominator > 0) {
      return Math.round((rawAutoFees[idx] / denominator) * orderServiceFee);
    }
    return idx === firstActiveIdx ? orderServiceFee : 0;
  });
}

@Injectable()
export class FeeService {
  constructor(private prisma: PrismaService) { }

  async getFeeRules(type: 'CUSTOMER' | 'RESELLER' | 'AUTO_CUSTOMER' | 'AUTO_RESELLER' | string = 'CUSTOMER'): Promise<FeeRule[]> {
    const isReseller = type === 'RESELLER' || type === 'AUTO_RESELLER';
    const key = isReseller ? 'feeRulesReseller' : 'feeRules';
    const setting = await this.prisma.setting.findUnique({ where: { key } });
    if (!setting?.value && isReseller) {
      const fallbackSetting = await this.prisma.setting.findUnique({ where: { key: 'feeRules' } });
      return normaliseRules(fallbackSetting?.value);
    }
    return normaliseRules(setting?.value);
  }

  calculateServiceFee(amount: number, rules: FeeRule[]) {
    return calculateServiceFeeFromRules(amount, rules);
  }

  calculateItemsServiceFee(items: Array<Record<string, any>>, rules: FeeRule[]) {
    return calculateItemsServiceFeeFromRules(items, rules);
  }
}
