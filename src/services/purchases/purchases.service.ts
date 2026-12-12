import { Injectable, BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../config/prisma/prisma.service';
import { RefundService } from '../shared/refund.service';
import { StockService } from '../shared/stock.service';
import { FeeService } from '../shared/fee.service';
import { InvoiceCalcService } from '../shared/invoice-calc.service';
import { sequence } from '../../common/utils/http.utils';
import {
  handlePurchasedTransitionHelper,
  handleUnavailableTransitionHelper,
} from './helpers/purchase-transitions.helper';
import {
  embedSortingIntoNotes,
  extractSortingFromNotes,
  formatConsolidatedPurchase,
  groupPurchasesByNumber,
} from './helpers/purchase-consolidation.helper';
import {
  cleanPurchaseData,
  syncNewProductSpecsHelper,
  syncPurchaseSpareStockHelper,
  updateConsolidatedPurchaseHelper,
} from './helpers/purchase-update.helper';

@Injectable()
export class PurchasesService {
  constructor(
    private prisma: PrismaService,
    private refundService: RefundService,
    private stockService: StockService,
    private feeService: FeeService,
    private invoiceCalcService: InvoiceCalcService,
  ) {}

  private isRowEligibleToBuy(r: {
    order_item_id: number | null;
    customer_segment: string | null;
    order_status: string | null;
    order_paid_amount: any;
    active_invoice_count: number;
    invoice_paid_amount: number;
  }): boolean {
    if (!r.order_item_id) return true;
    if (r.customer_segment === 'PRIORITY') return true;
    const paidAmount = Number(r.order_paid_amount || 0);
    return (
      (r.active_invoice_count > 0 && r.invoice_paid_amount > 0 && paidAmount > 0) ||
      (paidAmount > 0 && !['NEW', 'WAITING_DP'].includes(r.order_status || '')) ||
      ['DP_RECEIVED', 'PAID'].includes(r.order_status || '')
    );
  }

  async findAll(query: any) {
    const search = String(query.search || '').trim().slice(0, 100);
    const status = query.status ? String(query.status) : undefined;
    const periodId = query.periodId || query.period_id;
    const brand = query.brand || query.brandName || query.brand_name;
    const productId = query.productId || query.product_id;

    const conditions: Prisma.Sql[] = [
      Prisma.sql`(p.order_item_id IS NULL OR o.deleted_at IS NULL)`,
    ];
    if (status) {
      conditions.push(Prisma.sql`p.status::text = ${status}`);
    }
    if (periodId) {
      conditions.push(Prisma.sql`p.period_id = ${Number(periodId)}`);
    }
    if (productId) {
      const pid = Number(productId);
      conditions.push(Prisma.sql`(p.product_id = ${pid} OR oi.product_id = ${pid})`);
    }
    if (brand) {
      const b = String(brand).trim().toLowerCase();
      conditions.push(
        Prisma.sql`(LOWER(COALESCE(p.brand_name, '')) = ${b} OR LOWER(COALESCE(prod.brand_name, '')) = ${b})`
      );
    }
    if (search) {
      const pat = `%${search.toLowerCase()}%`;
      conditions.push(Prisma.sql`(
        LOWER(COALESCE(p.purchase_number, '')) LIKE ${pat}
        OR LOWER(COALESCE(p.brand_name, '')) LIKE ${pat}
        OR LOWER(COALESCE(prod.name, '')) LIKE ${pat}
        OR LOWER(COALESCE(prod.sku, '')) LIKE ${pat}
        OR LOWER(COALESCE(sh.name, '')) LIKE ${pat}
        OR LOWER(COALESCE(per.code, '')) LIKE ${pat}
        OR LOWER(COALESCE(per.name, '')) LIKE ${pat}
        OR LOWER(COALESCE(p.payment_method, '')) LIKE ${pat}
        OR LOWER(COALESCE(oi.manual_product_name, '')) LIKE ${pat}
        OR LOWER(COALESCE(o.order_number, '')) LIKE ${pat}
        OR LOWER(COALESCE(c.full_name, '')) LIKE ${pat}
      )`);
    }

    const whereSql = Prisma.join(conditions, ' AND ');

    // Lightweight single-roundtrip SQL query (excludes large `notes` column)
    const rawRows = await this.prisma.$queryRaw<
      Array<{
        id: number;
        purchase_number: string | null;
        purchase_date: Date | null;
        period_id: number | null;
        shopper_id: number | null;
        brand_name: string | null;
        quantity: number | null;
        estimated_price: any;
        actual_price: any;
        status: string;
        payment_method: string | null;
        order_item_id: number | null;
        period_name: string | null;
        period_code: string | null;
        shopper_name: string | null;
        product_name: string | null;
        order_status: string | null;
        order_paid_amount: any;
        customer_segment: string | null;
        active_invoice_count: number;
        invoice_paid_amount: number;
      }>
    >`
      SELECT
        p.id,
        p.purchase_number,
        p.purchase_date,
        p.period_id,
        p.shopper_id,
        p.brand_name,
        p.quantity,
        p.estimated_price,
        p.actual_price,
        p.status::text AS status,
        p.payment_method,
        p.order_item_id,
        per.name AS period_name,
        per.code AS period_code,
        sh.name AS shopper_name,
        COALESCE(prod.name, oi_prod.name, oi.manual_product_name, 'Item') AS product_name,
        o.status::text AS order_status,
        o.paid_amount AS order_paid_amount,
        c.segment::text AS customer_segment,
        COALESCE(inv_agg.active_invoice_count, 0)::int AS active_invoice_count,
        COALESCE(inv_agg.invoice_paid_amount, 0)::float AS invoice_paid_amount
      FROM purchases p
      LEFT JOIN jastip_periods per ON per.id = p.period_id
      LEFT JOIN users sh ON sh.id = p.shopper_id
      LEFT JOIN products prod ON prod.id = p.product_id
      LEFT JOIN order_items oi ON oi.id = p.order_item_id
      LEFT JOIN products oi_prod ON oi_prod.id = oi.product_id
      LEFT JOIN orders o ON o.id = oi.order_id
      LEFT JOIN customers c ON c.id = o.customer_id
      LEFT JOIN (
        SELECT
          io.order_id,
          COUNT(inv.id) AS active_invoice_count,
          SUM(COALESCE(inv.paid_amount, 0) + COALESCE(inv.deposit_amount, 0)) AS invoice_paid_amount
        FROM invoice_orders io
        JOIN invoices inv ON inv.id = io.invoice_id
        WHERE inv.deleted_at IS NULL AND inv.status != 'CANCELLED'
        GROUP BY io.order_id
      ) inv_agg ON inv_agg.order_id = o.id
      WHERE ${whereSql}
      ORDER BY p.purchase_date DESC NULLS LAST, p.id DESC
    `;

    // Group rows by event (period_id) or purchase_number before paginating
    const groupMap = new Map<string, typeof rawRows>();
    for (const r of rawRows) {
      const key = r.period_id
        ? `EVENT_${r.period_id}`
        : r.purchase_number || String(r.id);
      let list = groupMap.get(key);
      if (!list) {
        list = [];
        groupMap.set(key, list);
      }
      list.push(r);
    }

    const groups = Array.from(groupMap.values());
    const page = Math.max(1, Number(query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit || 10)));
    const skip = (page - 1) * limit;
    const pageGroups = groups.slice(skip, skip + limit);

    // Format only the consolidated groups on the active page
    const data = await Promise.all(
      pageGroups.map(async (group) => {
        const primary = group[0];
        let totalQuantity = 0;
        let eligibleQuantity = 0;
        let totalEstimatedPrice = 0;
        let rawTotalActualPrice = 0;
        let boughtEstimatedPrice = 0;
        let boughtActualPrice = 0;
        let allPurchased = true;
        let allUnavailable = true;
        let anySorting = false;
        let anyPurchased = false;
        const distinctNames = new Set<string>();

        for (const r of group) {
          const qty = Number(r.quantity || 1);
          const est = Number(r.estimated_price || 0);
          const act = Number(r.actual_price || 0);
          totalQuantity += qty;
          if (this.isRowEligibleToBuy(r)) eligibleQuantity += qty;
          totalEstimatedPrice += est;
          rawTotalActualPrice += act;

          if (r.status === 'PURCHASED') {
            anyPurchased = true;
            boughtEstimatedPrice += est;
            boughtActualPrice += act;
          } else {
            allPurchased = false;
          }
          if (r.status !== 'UNAVAILABLE') allUnavailable = false;
          if (r.status === 'SORTING') anySorting = true;

          if (r.product_name) distinctNames.add(r.product_name);
        }

        const groupStatus = allPurchased
          ? 'PURCHASED'
          : allUnavailable
            ? 'UNAVAILABLE'
            : anySorting
              ? 'SORTING'
              : anyPurchased
                ? 'PARTIAL'
                : 'WAITING_PURCHASE';

        let sortingLines: any[] = [];
        if (groupStatus === 'SORTING') {
          const noteRow = await this.prisma.purchase.findFirst({
            where: {
              ...(primary.period_id
                ? { period_id: primary.period_id }
                : primary.purchase_number
                  ? { purchase_number: primary.purchase_number }
                  : { id: primary.id }),
              notes: { contains: '<!--SORTING_DATA:' },
            },
            select: { notes: true },
          });
          if (noteRow?.notes) {
            sortingLines = extractSortingFromNotes(noteRow.notes).sortingLines;
          }
        }

        const sortedActualPrice =
          sortingLines.length > 0
            ? sortingLines.reduce(
                (sum, l) =>
                  sum + Math.max(0, Number(l.actualQty || 0)) * Math.max(0, Number(l.unitPrice || 0)),
                0
              )
            : rawTotalActualPrice;

        const totalActualPrice =
          groupStatus === 'SORTING' && sortingLines.length > 0
            ? sortedActualPrice
            : rawTotalActualPrice;

        const priceDifference =
          groupStatus === 'SORTING' && sortingLines.length > 0
            ? sortedActualPrice - totalEstimatedPrice
            : boughtActualPrice - boughtEstimatedPrice;

        const namesArr = Array.from(distinctNames);
        const productSummary =
          namesArr.length === 0
            ? 'Item'
            : namesArr.length === 1
              ? group.length > 1
                ? `${namesArr[0]} (${group.length} items/variants)`
                : namesArr[0]
              : `${namesArr[0]} + ${namesArr.length - 1} other items`;

        const periodObj = primary.period_id
          ? {
              id: primary.period_id,
              name: primary.period_name,
              code: primary.period_code,
            }
          : null;
        const shopperObj = primary.shopper_name ? { name: primary.shopper_name } : null;

        return {
          id: primary.id,
          purchase_number: primary.purchase_number,
          purchaseNumber: primary.purchase_number,
          batch_number: 1,
          batchNumber: 1,
          purchase_date: primary.purchase_date,
          purchaseDate: primary.purchase_date,
          period_id: primary.period_id,
          period: periodObj,
          shopper_id: primary.shopper_id,
          shopper: shopperObj,
          brand_name: primary.brand_name,
          brandName: primary.brand_name,
          status: groupStatus,
          product_summary: productSummary,
          product: { name: productSummary },
          quantity: totalQuantity,
          totalQuantity,
          eligibleQuantity,
          estimated_price: totalEstimatedPrice,
          estimatedPrice: totalEstimatedPrice,
          actual_price: totalActualPrice,
          actualPrice: totalActualPrice,
          price_difference: priceDifference,
          priceDifference,
          payment_method: primary.payment_method,
          paymentMethod: primary.payment_method,
        };
      })
    );

    return {
      data,
      total: groups.length,
      page,
      limit,
    };
  }

  async findOne(id: number, query?: any) {
    const target = await this.prisma.purchase.findUniqueOrThrow({
      where: { id },
      select: { id: true, period_id: true, purchase_number: true },
    });
    const where: any = target.period_id
      ? { period_id: target.period_id }
      : target.purchase_number
        ? { purchase_number: target.purchase_number }
        : { id: target.id };

    const hasPagination =
      query?.page !== undefined || query?.limit !== undefined;

    if (hasPagination) {
      const page = Math.max(1, Number(query.page || 1));
      const rawLimit = Number(query.limit ?? 10);
      const limit = rawLimit <= 0 ? 0 : Math.min(200, Math.max(1, rawLimit));
      const statusFilter = String(query.status || 'ALL').trim().toUpperCase();
      const itemFilter = String(query.itemFilter || 'ALL').trim().toLowerCase();
      const search = String(query.search || '').trim().toLowerCase();

      const whereClause = target.period_id
        ? Prisma.sql`p.period_id = ${target.period_id}`
        : target.purchase_number
          ? Prisma.sql`p.purchase_number = ${target.purchase_number}`
          : Prisma.sql`p.id = ${target.id}`;

      // Fetch lightweight rows in a single SQL roundtrip WITHOUT the large `notes` column
      const lightRows = await this.prisma.$queryRaw<
        Array<{
          id: number;
          purchase_number: string | null;
          purchase_date: Date | null;
          period_id: number | null;
          shopper_id: number | null;
          brand_name: string | null;
          variation: string | null;
          size: string | null;
          quantity: number | null;
          estimated_price: any;
          actual_price: any;
          price_difference: any;
          status: string;
          payment_method: string | null;
          order_item_id: number | null;
          product_id: number | null;
          p_product_name: string | null;
          oi_manual_product_name: string | null;
          oi_brand_name: string | null;
          oi_variation: string | null;
          oi_size: string | null;
          oi_kept_until: Date | null;
          oi_purchase_notes: string | null;
          oi_product_name: string | null;
          order_id: number | null;
          order_number: string | null;
          order_status: string | null;
          order_paid_amount: any;
          customer_full_name: string | null;
          customer_segment: string | null;
          wg_name: string | null;
          active_invoice_count: number;
          invoice_paid_amount: number;
        }>
      >`
        SELECT
          p.id, p.purchase_number, p.purchase_date, p.period_id, p.shopper_id,
          p.brand_name, p.variation, p.size, p.quantity, p.estimated_price,
          p.actual_price, p.price_difference, p.status, p.payment_method,
          p.order_item_id, p.product_id,
          prod.name AS p_product_name,
          oi.manual_product_name AS oi_manual_product_name,
          oi.brand_name AS oi_brand_name,
          oi.variation AS oi_variation,
          oi.size AS oi_size,
          oi.kept_until AS oi_kept_until,
          oi.purchase_notes AS oi_purchase_notes,
          oi_prod.name AS oi_product_name,
          o.id AS order_id,
          o.order_number AS order_number,
          o.status AS order_status,
          o.paid_amount AS order_paid_amount,
          c.full_name AS customer_full_name,
          c.segment AS customer_segment,
          wg.name AS wg_name,
          COALESCE(inv_agg.active_invoice_count, 0)::int AS active_invoice_count,
          COALESCE(inv_agg.invoice_paid_amount, 0)::float AS invoice_paid_amount
        FROM purchases p
        LEFT JOIN products prod ON prod.id = p.product_id
        LEFT JOIN order_items oi ON oi.id = p.order_item_id
        LEFT JOIN products oi_prod ON oi_prod.id = oi.product_id
        LEFT JOIN orders o ON o.id = oi.order_id
        LEFT JOIN customers c ON c.id = o.customer_id
        LEFT JOIN whatsapp_groups wg ON wg.id = c.whatsapp_group_id
        LEFT JOIN (
          SELECT
            io.order_id,
            COUNT(inv.id) AS active_invoice_count,
            SUM(COALESCE(inv.paid_amount, 0) + COALESCE(inv.deposit_amount, 0)) AS invoice_paid_amount
          FROM invoice_orders io
          JOIN invoices inv ON inv.id = io.invoice_id
          WHERE inv.deleted_at IS NULL AND inv.status != 'CANCELLED'
          GROUP BY io.order_id
        ) inv_agg ON inv_agg.order_id = o.id
        WHERE ${whereClause}
        ORDER BY p.id ASC
      `;

      const filterCounts: Record<string, { rows: number; pcs: number; orders?: number }> = {
        ALL: { rows: 0, pcs: 0 },
        AWAITING_DP: { rows: 0, pcs: 0, orders: 0 },
        SORTED: { rows: 0, pcs: 0 },
        BOUGHT: { rows: 0, pcs: 0 },
        TIDAK_DAPAT: { rows: 0, pcs: 0 },
        CANCELLED: { rows: 0, pcs: 0 },
        SPARE_STOCK: { rows: 0, pcs: 0 },
        TITIP_SIMPAN: { rows: 0, pcs: 0 },
        WAITING_FOR_PURCHASE: { rows: 0, pcs: 0 },
      };

      const awaitingDpOrderSet = new Set<number>();

      const overallMetrics = {
        totalSortedPcs: 0,
        totalRejectedPcs: 0,
        totalCancelledPcs: 0,
        totalSpareStockPcs: 0,
        totalEstimatedPrice: 0,
        totalActualPrice: 0,
        boughtEstimatedPrice: 0,
        boughtActualPrice: 0,
        totalQuantity: 0,
        eligibleQuantity: 0,
      };

      const itemBreakdownMap = new Map<
        string,
        {
          key: string;
          name: string;
          brandName: string;
          rows: number;
          pcs: number;
          boughtPcs: number;
          rejectedPcs: number;
          cancelledPcs: number;
        }
      >();

      const evaluated = lightRows.map((p) => {
        const isManualPurchase = !p.order_item_id;
        const isEligibleToBuy = this.isRowEligibleToBuy(p);

        const decision =
          p.status === 'PURCHASED'
            ? 'BOUGHT'
            : p.status === 'UNAVAILABLE'
              ? p.oi_purchase_notes === 'CANCEL_TO_STOCK'
                ? 'CANCELLED'
                : 'REJECTED'
              : 'IDLE';

        const disp = !isEligibleToBuy
          ? 'AWAITING_DP'
          : decision === 'BOUGHT'
            ? 'BOUGHT'
            : decision === 'REJECTED'
              ? 'TIDAK_DAPAT'
              : decision === 'CANCELLED'
                ? 'CANCELLED'
                : 'WAITING_FOR_PURCHASE';

        const qty = Number(p.quantity || 1);
        const est = Number(p.estimated_price || 0);
        const act = Number(p.actual_price || 0);
        const isKept = Boolean(p.oi_kept_until);
        const isSpare = isManualPurchase
          ? decision === 'BOUGHT' || decision === 'IDLE'
          : decision === 'CANCELLED' || decision === 'IDLE';

        overallMetrics.totalQuantity += qty;
        if (isEligibleToBuy) overallMetrics.eligibleQuantity += qty;
        overallMetrics.totalEstimatedPrice += est;
        overallMetrics.totalActualPrice += act;

        filterCounts.ALL.rows++;
        filterCounts.ALL.pcs += qty;
        if (filterCounts[disp]) {
          filterCounts[disp].rows++;
          filterCounts[disp].pcs += qty;
        }
        if (disp === 'AWAITING_DP' && p.order_id) {
          awaitingDpOrderSet.add(p.order_id);
        }
        if (decision !== 'IDLE') {
          filterCounts.SORTED.rows++;
          filterCounts.SORTED.pcs += qty;
        }
        if (isKept) {
          filterCounts.TITIP_SIMPAN.rows++;
          filterCounts.TITIP_SIMPAN.pcs += qty;
        }
        if (isSpare) {
          filterCounts.SPARE_STOCK.rows++;
          filterCounts.SPARE_STOCK.pcs += qty;
        }

        if (decision === 'BOUGHT') {
          overallMetrics.totalSortedPcs += qty;
          overallMetrics.boughtEstimatedPrice += est;
          overallMetrics.boughtActualPrice += act;
        } else if (decision === 'REJECTED') {
          overallMetrics.totalRejectedPcs += qty;
        } else if (decision === 'CANCELLED') {
          overallMetrics.totalCancelledPcs += qty;
          overallMetrics.totalSpareStockPcs += qty;
        }

        const prodName = p.p_product_name || p.oi_product_name || p.oi_manual_product_name || 'Item';
        const brandName = p.brand_name || p.oi_brand_name || 'Item';
        const prodKey = prodName.trim().toLowerCase();

        const matchesStatus =
          statusFilter === 'ALL' ||
          (statusFilter === 'TITIP_SIMPAN' && isKept) ||
          (statusFilter === 'SORTED' && decision !== 'IDLE') ||
          (statusFilter === 'SPARE_STOCK' && isSpare) ||
          disp === statusFilter;

        const haystack = search
          ? [
              p.order_number,
              p.customer_full_name,
              p.wg_name,
              p.brand_name,
              p.oi_brand_name,
              prodName,
              p.variation || p.oi_variation,
              p.size || p.oi_size,
            ]
              .filter(Boolean)
              .join(' ')
              .toLowerCase()
          : '';
        const matchesSearch = !search || haystack.includes(search);

        if (matchesStatus && matchesSearch) {
          if (!itemBreakdownMap.has(prodKey)) {
            itemBreakdownMap.set(prodKey, {
              key: prodKey,
              name: prodName.trim(),
              brandName: brandName.trim(),
              rows: 0,
              pcs: 0,
              boughtPcs: 0,
              rejectedPcs: 0,
              cancelledPcs: 0,
            });
          }
          const b = itemBreakdownMap.get(prodKey)!;
          b.rows++;
          b.pcs += qty;
          if (decision === 'BOUGHT') b.boughtPcs += qty;
          if (decision === 'REJECTED') b.rejectedPcs += qty;
          if (decision === 'CANCELLED') b.cancelledPcs += qty;
        }

        const matchesItem = itemFilter === 'ALL' || itemFilter === 'all' || prodKey === itemFilter;
        return {
          row: p,
          matches: matchesStatus && matchesSearch && matchesItem,
        };
      });

      filterCounts.AWAITING_DP.orders = awaitingDpOrderSet.size;

      const filteredRows = evaluated.filter((x) => x.matches).map((x) => x.row);
      const filteredTotal = filteredRows.length;
      const totalPages = limit > 0 ? Math.max(1, Math.ceil(filteredTotal / limit)) : 1;
      const safePage = Math.min(page, totalPages);
      const pageRows =
        limit > 0
          ? filteredRows.slice((safePage - 1) * limit, safePage * limit)
          : filteredRows;
      const pageIds = pageRows.map((r) => r.id);

      const detailedRows = pageIds.length
        ? await this.prisma.purchase.findMany({
            where: { id: { in: pageIds } },
            orderBy: [{ id: 'asc' }],
            include: {
              product: true,
              period: true,
              shopper: { select: { name: true } },
              order_item: {
                include: {
                  product: true,
                  order: {
                    include: {
                      customer: { include: { whatsapp_group: true } },
                      invoice_links: { include: { invoice: true } },
                    },
                  },
                },
              },
            },
          })
        : [];

      // Format page items while preserving full-event header metadata & metrics
      let formattedPage = detailedRows.length
        ? formatConsolidatedPurchase(detailedRows)
        : null;

      if (!formattedPage && lightRows.length > 0) {
        const period = target.period_id
          ? await this.prisma.jastip_period.findUnique({ where: { id: target.period_id } })
          : null;
        formattedPage = formatConsolidatedPurchase([
          { ...lightRows[0], period, order_item: null },
        ]);
      }

      const allStatuses = lightRows.map((r) => r.status);
      const fullGroupStatus = allStatuses.every((s) => s === 'PURCHASED')
        ? 'PURCHASED'
        : allStatuses.every((s) => s === 'UNAVAILABLE')
          ? 'UNAVAILABLE'
          : allStatuses.some((s) => s === 'SORTING')
            ? 'SORTING'
            : allStatuses.some((s) => s === 'PURCHASED')
              ? 'PARTIAL'
              : 'WAITING_PURCHASE';

      let sortingFromAny = detailedRows.reduce<any[]>((acc, r) => {
        if (acc.length > 0) return acc;
        return extractSortingFromNotes(r.notes).sortingLines;
      }, []);

      if (sortingFromAny.length === 0) {
        const noteRow = await this.prisma.purchase.findFirst({
          where: { ...where, notes: { contains: '__SORTING_LINES__' } },
          select: { notes: true },
        });
        if (noteRow?.notes) {
          sortingFromAny = extractSortingFromNotes(noteRow.notes).sortingLines;
        }
      }

      return {
        ...formattedPage,
        items: detailedRows.length ? formattedPage.items : [],
        status: fullGroupStatus,
        sorting_lines: sortingFromAny,
        sortingLines: sortingFromAny,
        quantity: overallMetrics.totalQuantity,
        totalQuantity: overallMetrics.totalQuantity,
        eligibleQuantity: overallMetrics.eligibleQuantity,
        estimated_price: overallMetrics.totalEstimatedPrice,
        estimatedPrice: overallMetrics.totalEstimatedPrice,
        actual_price: overallMetrics.totalActualPrice,
        actualPrice: overallMetrics.totalActualPrice,
        price_difference:
          overallMetrics.boughtActualPrice - overallMetrics.boughtEstimatedPrice,
        priceDifference:
          overallMetrics.boughtActualPrice - overallMetrics.boughtEstimatedPrice,
        filterCounts,
        overallMetrics,
        itemBreakdownList: Array.from(itemBreakdownMap.values()).sort((a, b) =>
          a.name.localeCompare(b.name)
        ),
        pagination: {
          total: lightRows.length,
          filteredTotal,
          page: safePage,
          limit,
          totalPages,
        },
      };
    }

    const allRows = await this.prisma.purchase.findMany({
      where,
      orderBy: [{ id: 'asc' }],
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
        currency_code: true,
        exchange_rate: true,
        payment_method: true,
        receipt_url: true,
        product: true,
        period: true,
        shopper: { select: { name: true } },
        order_item: {
          include: {
            product: true,
            order: {
              include: {
                customer: { include: { whatsapp_group: true } },
                invoice_links: { include: { invoice: true } },
              },
            },
          },
        },
      },
    });
    const noteRow = await this.prisma.purchase.findFirst({
      where: { ...where, notes: { not: null } },
      orderBy: [{ id: 'asc' }],
      select: { notes: true },
    });
    if (allRows.length > 0 && noteRow?.notes) {
      (allRows[0] as any).notes = noteRow.notes;
    }
    return formatConsolidatedPurchase(allRows);
  }

  async getSummary() {
    const raw = await this.prisma.purchase.findMany({
      where: {
        OR: [
          { order_item_id: null },
          { order_item: { order: { deleted_at: null } } },
        ],
      },
      select: { purchase_number: true, status: true, period_id: true },
    });
    const map = new Map<string, string[]>();
    raw.forEach((r) => {
      const key = r.period_id
        ? `EVENT_${r.period_id}`
        : r.purchase_number || 'UNKNOWN';
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(r.status);
    });

    const summary = {
      TOTAL: map.size,
      WAITING_PURCHASE: 0,
      SORTING: 0,
      PURCHASED: 0,
      UNAVAILABLE: 0,
    };

    for (const statuses of map.values()) {
      if (statuses.every((s) => s === 'PURCHASED')) summary.PURCHASED++;
      else if (statuses.every((s) => s === 'UNAVAILABLE')) summary.UNAVAILABLE++;
      else if (statuses.some((s) => s === 'SORTING')) summary.SORTING++;
      else summary.WAITING_PURCHASE++;
    }

    return summary;
  }

  async create(body: any, userId?: number) {
    const oItemId = body.order_item_id ?? body.orderItemId;
    const cleaned = cleanPurchaseData(body);

    // Manual purchase flow (no order_item_id) — supported for both Normal Events and Live Shopping events
    if (!oItemId) {
      const periodId = cleaned.period_id || Number(body.period_id || body.periodId || 0);
      if (!periodId) {
        throw new BadRequestException('Please select an event.');
      }
      const period = await this.prisma.jastip_period.findUnique({
        where: { id: Number(periodId) },
      });
      if (!period) {
        throw new BadRequestException('Selected event was not found.');
      }

      const parseTagList = (raw: any): string[] => {
        if (!raw) return [];
        const list = Array.isArray(raw)
          ? raw.map(String).map((s) => s.trim()).filter(Boolean)
          : String(raw)
              .split(/[,;\n]/)
              .map((s) => s.trim())
              .filter(Boolean);

        const seen = new Set<string>();
        const deduped: string[] = [];
        for (const item of list) {
          const lower = item.toLowerCase();
          if (!seen.has(lower)) {
            seen.add(lower);
            deduped.push(item);
          }
        }
        return deduped;
      };

      const rawVariantItems = Array.isArray(body.variantItems) && body.variantItems.length > 0
        ? body.variantItems
        : [
            {
              variant: '',
              size: '',
              quantity: Math.max(1, Number(cleaned.quantity || body.quantity || 1)),
              buyPrice: Number(body.newProductBuyPrice ?? 0),
              sellingPrice: Number(body.newProductSellingPrice ?? 0),
            },
          ];

      const normalizedItems = rawVariantItems.map((it: any) => ({
        variant: String(it.variant || '').trim(),
        size: String(it.size || '').trim(),
        quantity: Math.max(1, Number(it.quantity || 1)),
        buyPrice: Math.max(0, Number(it.buyPrice || 0)),
        sellingPrice: Math.max(0, Number(it.sellingPrice ?? 0)),
      }));

      // Group rows with the same (buyPrice, sellingPrice) into 1 rule; split different prices into separate rules
      const buildGroupedRules = (
        rows: Array<{ variant: string; size: string; buyPrice: number; sellingPrice: number }>,
        existingRules: any[] = [],
        fallbackSellingPrice = 0
      ) => {
        const ruleMap = new Map<
          string,
          { variants: Set<string>; sizes: Set<string>; buyPrice: number; sellingPrice: number }
        >();

        // Lookup existing selling price for a (variant, size) so updating buyPrice (modal) never overwrites sellingPrice with buyPrice
        const findExistingSellPrice = (v: string, s: string): number => {
          const nv = v.trim().toLowerCase();
          const ns = s.trim().toLowerCase();
          for (const r of existingRules) {
            const rVars = (Array.isArray(r.variants) ? r.variants : []).map((x: any) => String(x).trim().toLowerCase());
            const rSizes = (Array.isArray(r.sizes) ? r.sizes : []).map((x: any) => String(x).trim().toLowerCase());
            const vMatch = rVars.length === 0 || (nv && rVars.includes(nv));
            const sMatch = rSizes.length === 0 || (ns && rSizes.includes(ns));
            if (vMatch && sMatch && Number(r.sellingPrice || 0) > 0) {
              return Number(r.sellingPrice);
            }
          }
          return fallbackSellingPrice;
        };

        // Seed from existing rules if updating an existing product
        for (const r of existingRules) {
          const bp = Math.max(0, Number(r.buyPrice ?? 0));
          const sp = Math.max(0, Number(r.sellingPrice ?? 0));
          if (bp <= 0 && sp <= 0) continue;
          const key = `${bp}___${sp}`;
          if (!ruleMap.has(key)) {
            ruleMap.set(key, {
              variants: new Set<string>(),
              sizes: new Set<string>(),
              buyPrice: bp,
              sellingPrice: sp,
            });
          }
          const grp = ruleMap.get(key)!;
          (Array.isArray(r.variants) ? r.variants : []).forEach((v: any) => {
            if (v && String(v).trim()) grp.variants.add(String(v).trim());
          });
          (Array.isArray(r.sizes) ? r.sizes : []).forEach((s: any) => {
            if (s && String(s).trim()) grp.sizes.add(String(s).trim());
          });
        }

        // Add/merge current purchase items
        for (const row of rows) {
          const bp = Math.max(0, Number(row.buyPrice || 0));
          const sp =
            Number(row.sellingPrice || 0) > 0
              ? Math.max(0, Number(row.sellingPrice))
              : findExistingSellPrice(row.variant, row.size);
          if (bp <= 0 && sp <= 0) continue;
          const key = `${bp}___${sp}`;
          if (!ruleMap.has(key)) {
            ruleMap.set(key, {
              variants: new Set<string>(),
              sizes: new Set<string>(),
              buyPrice: bp,
              sellingPrice: sp,
            });
          }
          const grp = ruleMap.get(key)!;
          if (row.variant) grp.variants.add(row.variant);
          if (row.size) grp.sizes.add(row.size);
        }

        return Array.from(ruleMap.values()).map((g) => ({
          variants: Array.from(g.variants),
          sizes: Array.from(g.sizes),
          buyPrice: g.buyPrice,
          sellingPrice: g.sellingPrice,
        }));
      };

      const rawImgs = body.newProductImageUrls;
      const imgs: string[] = Array.isArray(rawImgs) ? rawImgs.filter(Boolean) : [];

      let productId =
        cleaned.product_id ||
        (body.productId && body.productId !== '__NEW_PRODUCT__' ? Number(body.productId) : null);

      if (!productId && (body.productId === '__NEW_PRODUCT__' || body.newProductName)) {
        const newName = String(body.newProductName || '').trim();
        if (!newName) {
          throw new BadRequestException('Please enter a name for the new product.');
        }

        const allVariants = Array.from(
          new Set([
            ...parseTagList(body.newProductVariant),
            ...normalizedItems.map((i) => i.variant).filter(Boolean),
          ])
        );
        const allSizes = Array.from(
          new Set([
            ...parseTagList(body.newProductSize),
            ...normalizedItems.map((i) => i.size).filter(Boolean),
          ])
        );

        const variantRules = buildGroupedRules(
          normalizedItems,
          [],
          Number(body.newProductSellingPrice ?? 0)
        );
        const baseBuyPrice =
          normalizedItems[0]?.buyPrice ?? Number(body.newProductBuyPrice ?? 0);
        const baseSellingPrice =
          normalizedItems.find((i) => i.sellingPrice > 0)?.sellingPrice ??
          Number(body.newProductSellingPrice ?? 0);

        const createdProd = await this.prisma.product.create({
          data: {
            sku: sequence('SKU'),
            name: newName,
            brand_name: body.newProductBrand ? String(body.newProductBrand).trim() : null,
            category: body.newProductCategory ? String(body.newProductCategory).trim() : null,
            variant: allVariants.length > 0 ? allVariants.join(', ') : null,
            size: allSizes.length > 0 ? allSizes.join(', ') : null,
            buy_price: baseBuyPrice,
            selling_price: baseSellingPrice,
            variant_prices: {
              variantRules,
              bundleRules: [],
            } as any,
            image_url: imgs[0] || null,
            image_urls: imgs,
            stock_mode: 'EVENT',
            stock_quantity: 0,
            period_id: period.id,
          },
        });
        productId = createdProd.id;
      }

      if (!productId) {
        throw new BadRequestException('Please select a product for this event purchase.');
      }

      let product = await this.prisma.product.findUniqueOrThrow({
        where: { id: Number(productId) },
      });

      // If selecting an existing product, merge new variants, sizes, optional images, and grouped variantRules into that 1 product
      if (body.productId !== '__NEW_PRODUCT__') {
        const mergedVariants = parseTagList([
          ...parseTagList(product.variant),
          ...parseTagList(body.newProductVariant),
          ...normalizedItems.map((i) => i.variant).filter(Boolean),
        ]);
        const mergedSizes = parseTagList([
          ...parseTagList(product.size),
          ...parseTagList(body.newProductSize),
          ...normalizedItems.map((i) => i.size).filter(Boolean),
        ]);

        const existingVp: any =
          product.variant_prices && typeof product.variant_prices === 'object'
            ? product.variant_prices
            : {};
        const existingVariantRules = Array.isArray(existingVp)
          ? existingVp
          : Array.isArray(existingVp.variantRules)
            ? existingVp.variantRules
            : [];
        const existingBundleRules = Array.isArray(existingVp.bundleRules)
          ? existingVp.bundleRules
          : [];

        const mergedVariantRules = buildGroupedRules(
          normalizedItems,
          existingVariantRules,
          Number(product.selling_price || 0)
        );

        const nextBuyPrice =
          normalizedItems[0]?.buyPrice > 0
            ? normalizedItems[0].buyPrice
            : Number(product.buy_price || 0);
        const nextSellingPrice =
          Number(product.selling_price || 0) > 0
            ? Number(product.selling_price)
            : normalizedItems.find((i) => i.sellingPrice > 0)?.sellingPrice || 0;

        product = await this.prisma.product.update({
          where: { id: product.id },
          data: {
            variant: mergedVariants.length > 0 ? mergedVariants.join(', ') : product.variant,
            size: mergedSizes.length > 0 ? mergedSizes.join(', ') : product.size,
            buy_price: nextBuyPrice,
            selling_price: nextSellingPrice,
            variant_prices: {
              variantRules: mergedVariantRules,
              bundleRules: existingBundleRules,
            } as any,
            ...(imgs.length > 0
              ? { image_url: imgs[0], image_urls: imgs }
              : {}),
          },
        });
      }

      const existingEventPurchase = await this.prisma.purchase.findFirst({
        where: { period_id: period.id },
        orderBy: [{ batch_number: 'asc' }, { id: 'asc' }],
      });
      const status = cleaned.status || 'WAITING_PURCHASE';
      const purchaseNumber =
        cleaned.purchase_number ||
        existingEventPurchase?.purchase_number ||
        sequence('PUR');
      const brandName =
        cleaned.brand_name && cleaned.brand_name !== '-'
          ? cleaned.brand_name
          : product.brand_name || '-';

      const createdPurchases: any[] = [];

      for (const row of normalizedItems) {
        const rowQty = Math.max(1, Number(row.quantity || 1));
        const unitCost =
          row.buyPrice > 0 ? row.buyPrice : Number(product.buy_price || 0);
        const rowCost = unitCost * rowQty;

        const createdRow = await this.prisma.purchase.create({
          data: {
            ...cleaned,
            order_item_id: null,
            period_id: period.id,
            product_id: product.id,
            brand_name: brandName,
            variation: row.variant || null,
            size: row.size || null,
            quantity: rowQty,
            status,
            purchase_number: purchaseNumber,
            shopper_id: cleaned.shopper_id || userId,
            estimated_price: rowCost,
            actual_price: rowCost,
            price_difference: 0,
            currency_code: 'IDR',
            exchange_rate: 1,
          },
          include: {
            product: true,
            period: true,
          },
        });
        createdPurchases.push(createdRow);
      }

      return createdPurchases[0];
    }

    const item = await this.prisma.order_item.findUniqueOrThrow({
      where: { id: Number(oItemId) },
      include: {
        product: true,
        order: { include: { customer: true } },
      },
    });
    const status = cleaned.status || 'WAITING_PURCHASE';
    const buyPrice = Number(item.product?.buy_price || 0);
    const unitCost = buyPrice > 0
      ? buyPrice
      : Number(item.target_price_idr ?? item.unit_price_foreign ?? 0);
    const qty = Number(cleaned.quantity || item.quantity || 1);
    const defaultCost = unitCost * qty;
    const estimated = Number(cleaned.estimated_price ?? defaultCost);
    const actual = Number(cleaned.actual_price ?? estimated);

    const data = await this.prisma.purchase.create({
      data: {
        ...cleaned,
        order_item_id: item.id,
        period_id: cleaned.period_id || item.order.period_id,
        brand_name: cleaned.brand_name || item.brand_name || '-',
        quantity: cleaned.quantity || item.quantity || 1,
        status,
        product_id: cleaned.product_id !== undefined ? cleaned.product_id : item.product_id || null,
        purchase_number: cleaned.purchase_number || sequence('PUR'),
        shopper_id: cleaned.shopper_id || userId,
        estimated_price: estimated,
        actual_price: actual,
        price_difference: actual - estimated,
        currency_code: 'IDR',
        exchange_rate: 1,
      },
      include: {
        order_item: { include: { order: { include: { customer: true } } } },
      },
    });

    if (status === 'PURCHASED' && data.order_item) {
      await handlePurchasedTransitionHelper(
        this.prisma,
        data.order_item.order,
        item.id,
        item.fulfillment_status,
        userId
      );
      await this.invoiceCalcService.refreshPaymentTarget({ order_id: data.order_item.order_id });
    } else if (status === 'UNAVAILABLE' && data.order_item) {
      await handleUnavailableTransitionHelper(
        this.prisma,
        this.refundService,
        data.order_item.order,
        item.id,
        item.fulfillment_status,
        userId
      );
      await this.invoiceCalcService.refreshPaymentTarget({ order_id: data.order_item.order_id });
    }

    return data;
  }

  async update(id: number, body: any, userId?: number) {
    if (Array.isArray(body.items)) {
      const currentMeta = await this.prisma.purchase.findUniqueOrThrow({
        where: { id },
        select: { id: true, purchase_number: true },
      });
      const targetId = await updateConsolidatedPurchaseHelper(
        this.prisma,
        this.refundService,
        currentMeta.purchase_number,
        body,
        userId,
        this.stockService,
        this.feeService,
        this.invoiceCalcService,
      );
      if (body._paginated) {
        return { id: targetId || currentMeta.id, success: true };
      }
      return this.findOne(targetId || currentMeta.id);
    }

    const current = await this.prisma.purchase.findUniqueOrThrow({
      where: { id },
      include: {
        period: true,
        order_item: {
          include: { order: { include: { customer: true } } },
        },
      },
    });

    const cleaned = cleanPurchaseData(body);
    const estimated = Number(cleaned.estimated_price ?? current.estimated_price);
    const actual = Number(cleaned.actual_price ?? current.actual_price);
    const price_difference = actual - estimated;
    const nextQty = Number(cleaned.quantity ?? current.quantity);
    const targetStatus = cleaned.status || current.status;

    if (Array.isArray(body.newProductSpecs) && body.newProductSpecs.length > 0) {
      await syncNewProductSpecsHelper(this.prisma, body.newProductSpecs);
    }

    const existingExtracted = extractSortingFromNotes(current.notes);
    const nextCleanNotes =
      cleaned.notes !== undefined ? cleaned.notes : existingExtracted.cleanNotes;
    const nextSortingLines = Array.isArray(body.sortingLines)
      ? body.sortingLines
      : existingExtracted.sortingLines;
    const mergedNotes = embedSortingIntoNotes(nextCleanNotes, nextSortingLines);
    if (cleaned.notes !== undefined || Array.isArray(body.sortingLines)) {
      cleaned.notes = mergedNotes;
    }

    // If updating a consolidated event purchase (e.g. status transition to SORTING or updating sortingLines), update all rows sharing the same event/purchase_number
    if ((current.period_id || current.purchase_number) && (body.status || Array.isArray(body.sortingLines))) {
      await this.prisma.purchase.updateMany({
        where: current.period_id
          ? { period_id: current.period_id }
          : { purchase_number: current.purchase_number },
        data: {
          ...(body.status ? { status: body.status } : {}),
          ...(body.shopper_id !== undefined ? { shopper_id: Number(body.shopper_id) || null } : {}),
          ...(body.payment_method !== undefined ? { payment_method: body.payment_method } : {}),
          ...(cleaned.notes !== undefined || Array.isArray(body.sortingLines)
            ? { notes: mergedNotes }
            : {}),
          ...(body.receipt_url !== undefined ? { receipt_url: body.receipt_url } : {}),
        },
      });
    }

    const data = await this.prisma.purchase.update({
      where: { id: current.id },
      data: {
        ...cleaned,
        product_id: cleaned.product_id === undefined ? undefined : cleaned.product_id || null,
        estimated_price: estimated,
        actual_price: actual,
        price_difference,
        currency_code: 'IDR',
        exchange_rate: 1,
      },
      include: {
        order_item: {
          include: { order: { include: { customer: true } } },
        },
      },
    });

    // Do NOT sync product stock during intermediate status updates or sorting transitions.
    // Stock synchronization happens strictly when the user verifies Bought/Reject and executes Save on the checklist.
    if (body.status && body.status !== current.status && current.order_item && current.order_item_id) {
      const order = current.order_item.order;
      const order_item_id = current.order_item_id;
      const from_status = current.order_item.fulfillment_status;

      if (body.status === 'PURCHASED') {
        await handlePurchasedTransitionHelper(
          this.prisma,
          order,
          order_item_id,
          from_status,
          userId
        );
        await this.invoiceCalcService.refreshPaymentTarget({ order_id: order.id });
      } else if (body.status === 'UNAVAILABLE') {
        await handleUnavailableTransitionHelper(
          this.prisma,
          this.refundService,
          order,
          order_item_id,
          from_status,
          userId
        );
        await this.invoiceCalcService.refreshPaymentTarget({ order_id: order.id });
      }
    }

    if (current.purchase_number) {
      return this.findOne(current.id);
    }

    return data;
  }
}
