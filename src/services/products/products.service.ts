import { Injectable, ConflictException } from '@nestjs/common';
import { PrismaService } from '../../config/prisma/prisma.service';
import { StockService } from '../shared/stock.service';
import { sequence } from '../../common/utils/http.utils';
import { extractSortingFromNotes } from '../purchases/helpers/purchase-consolidation.helper';

@Injectable()
export class ProductsService {
  constructor(
    private prisma: PrismaService,
    private stockService: StockService,
  ) { }

  async findAll(query: any) {
    const page = Math.max(1, Number(query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit || 10)));
    const skip = (page - 1) * limit;
    const search = String(query.search || '').trim().slice(0, 100);
    const stock_mode = query.stock_mode ? String(query.stock_mode) : undefined;
    const period_id = query.period_id ? Number(query.period_id) : query.eventId ? Number(query.eventId) : undefined;
    const lowStock = String(query.lowStock || '') === '1';
    const category = query.category && query.category !== 'ALL' ? String(query.category) : undefined;
    const brand_name = query.brand_name && query.brand_name !== 'ALL' ? String(query.brand_name) : undefined;
    const activePeriod = String(query.activePeriod || '') === 'true';

    let periodFilter = {};
    if (period_id) {
      const period = await this.prisma.jastip_period.findUnique({ where: { id: period_id } });
      if (period?.code === 'READY-STOCK') {
        periodFilter = { stock_mode: { in: ['READY_STOCK', 'BOTH'] } };
      } else {
        periodFilter = { period_id };
      }
    } else if (activePeriod) {
      periodFilter = {
        OR: [
          { stock_mode: { in: ['READY_STOCK', 'BOTH'] } },
          { period: { status: 'OPEN' } }
        ]
      };
    }

    const where: any = {
      deleted_at: null,
      ...(stock_mode ? { stock_mode } : {}),
      ...(category ? { category: { contains: category, mode: 'insensitive' } } : {}),
      ...(brand_name ? { brand_name: { contains: brand_name, mode: 'insensitive' } } : {}),
      ...periodFilter,
      ...(search
        ? {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { sku: { contains: search, mode: 'insensitive' } },
            { brand_name: { contains: search, mode: 'insensitive' } },
            { variant: { contains: search, mode: 'insensitive' } },
            { size: { contains: search, mode: 'insensitive' } },
            { category: { contains: search, mode: 'insensitive' } },
            { store_location: { contains: search, mode: 'insensitive' } },
            { notes: { contains: search, mode: 'insensitive' } },
          ],
        }
        : {}),
    };

    const isLite =
      String(query.lite || '') === 'true' ||
      String(query.lite || '') === '1' ||
      String(query.includeStocks || '') === 'false';

    const [rows, total] = await Promise.all([
      this.prisma.product.findMany({
        where,
        skip,
        take: limit,
        orderBy: { created_at: 'desc' },
        include: {
          period: { select: { id: true, name: true, code: true, type: true } },
        },
      }),
      this.prisma.product.count({ where }),
    ]);

    if (isLite) {
      const data = lowStock
        ? rows.filter(
            (row: any) =>
              ['READY_STOCK', 'BOTH'].includes(row.stock_mode) &&
              row.stock_quantity - row.reserved_quantity <= row.low_stock_threshold
          )
        : rows;
      return { data, total: lowStock ? data.length : total, page, limit };
    }

    const availProductIds = rows
      .filter(
        (r: any) =>
          Math.max(0, Number(r.stock_quantity || 0) - Number(r.reserved_quantity || 0)) > 0
      )
      .map((r: any) => r.id);

    const purchasesByProduct = new Map<number, any[]>();
    const orderItemsByProduct = new Map<number, any[]>();
    const sortingByBatch = new Map<string, any[]>();

    if (availProductIds.length > 0) {
      const [availPurchases, availOrderItems] = await Promise.all([
        this.prisma.purchase.findMany({
          where: {
            product_id: { in: availProductIds },
            status: { in: ['SORTING', 'PURCHASED'] },
          },
          select: {
            id: true,
            product_id: true,
            purchase_number: true,
            order_item_id: true,
            status: true,
            variation: true,
            size: true,
            quantity: true,
          },
        }),
        this.prisma.order_item.findMany({
          where: {
            product_id: { in: availProductIds },
            fulfillment_status: { not: 'UNAVAILABLE' },
            order: { deleted_at: null, status: { not: 'CANCELLED' } },
          },
          select: { product_id: true, variation: true, size: true, quantity: true },
        }),
      ]);

      const distinctBatchNums = Array.from(
        new Set(availPurchases.map((p) => p.purchase_number).filter(Boolean))
      );
      if (distinctBatchNums.length > 0) {
        const noteRows = await this.prisma.purchase.findMany({
          where: {
            purchase_number: { in: distinctBatchNums },
            notes: { contains: '<!--SORTING_DATA:' },
          },
          distinct: ['purchase_number'],
          select: { purchase_number: true, notes: true },
        });
        for (const nr of noteRows) {
          const { sortingLines } = extractSortingFromNotes(nr.notes);
          if (sortingLines.length > 0) {
            sortingByBatch.set(nr.purchase_number, sortingLines);
          }
        }
      }

      for (const p of availPurchases) {
        if (!p.product_id) continue;
        if (!purchasesByProduct.has(p.product_id)) purchasesByProduct.set(p.product_id, []);
        purchasesByProduct.get(p.product_id)!.push(p);
      }
      for (const oi of availOrderItems) {
        if (!oi.product_id) continue;
        if (!orderItemsByProduct.has(oi.product_id)) orderItemsByProduct.set(oi.product_id, []);
        orderItemsByProduct.get(oi.product_id)!.push(oi);
      }
    }

    const parseTags = (raw?: string | null): string[] =>
      raw
        ? String(raw)
            .split(/[,;\n]/)
            .map((s) => s.trim())
            .filter(Boolean)
        : [];

    const enrichedRows = rows.map((row: any) => {
      const totalAvail = Math.max(
        0,
        Number(row.stock_quantity || 0) - Number(row.reserved_quantity || 0)
      );
      if (totalAvail <= 0) {
        return {
          ...row,
          available_variant_stocks: [],
        };
      }

      const allPurchases = purchasesByProduct.get(row.id) || [];
      const activeOrderItems = orderItemsByProduct.get(row.id) || [];

      let availableVariantStocks: Array<{
        variant: string;
        size: string;
        available: number;
      }> = [];

      const stockMap = new Map<
        string,
        { variant: string; size: string; purchased: number; ordered: number }
      >();

      const addPurchasedEntry = (vRaw: any, sRaw: any, qtyRaw: any) => {
        const qty = Math.max(0, Number(qtyRaw || 0));
        if (qty <= 0) return;
        const v = String(vRaw || '').trim();
        const s = String(sRaw || '').trim();
        const normV = v.toLowerCase() === 'default' || v === '-' ? '' : v;
        const normS = s === '-' ? '' : s;
        const key = `${normV.toLowerCase()}___${normS.toLowerCase()}`;
        if (!stockMap.has(key)) {
          stockMap.set(key, { variant: normV, size: normS, purchased: 0, ordered: 0 });
        }
        stockMap.get(key)!.purchased += qty;
      };

      // 1) Check sortingLines per unique purchase_number
      const seenSortingBatches = new Set<string>();
      const batchesWithSorting = new Set<string>();
      for (const p of allPurchases) {
        const pNum = p.purchase_number || `ROW_${p.id}`;
        if (seenSortingBatches.has(pNum)) continue;
        seenSortingBatches.add(pNum);
        const sortingLines = p.purchase_number ? sortingByBatch.get(p.purchase_number) || [] : [];
        if (sortingLines.length > 0) {
          const matchingLines = sortingLines.filter(
            (l: any) =>
              Number(l.productId || l.product_id || 0) === row.id ||
              (!l.productId &&
                !l.product_id &&
                String(l.productName || '').trim().toLowerCase() ===
                  String(row.name || '').trim().toLowerCase())
          );
          if (matchingLines.length > 0) {
            batchesWithSorting.add(pNum);
            for (const l of matchingLines) {
              addPurchasedEntry(l.variant || l.variation, l.size, l.actualQty);
            }
          }
        }
      }

      // 2) Manual purchases (order_item_id === null) from batches not already counted via sortingLines
      for (const p of allPurchases) {
        const pNum = p.purchase_number || `ROW_${p.id}`;
        if (!p.order_item_id && p.status === 'PURCHASED' && !batchesWithSorting.has(pNum)) {
          addPurchasedEntry(p.variation, p.size, p.quantity);
        }
      }

      if (stockMap.size > 0) {
        for (const oi of activeOrderItems) {
          const vRaw = String(oi.variation || '').trim();
          const sRaw = String(oi.size || '').trim();
          const v = vRaw.toLowerCase() === 'default' || vRaw === '-' ? '' : vRaw;
          const s = sRaw === '-' ? '' : sRaw;
          const exactKey = `${v.toLowerCase()}___${s.toLowerCase()}`;
          const qty = Math.max(0, Number(oi.quantity || 0));
          if (stockMap.has(exactKey)) {
            stockMap.get(exactKey)!.ordered += qty;
          } else {
            const fallbackEntry = Array.from(stockMap.values()).find(
              (entry) =>
                (entry.variant.toLowerCase() === v.toLowerCase() || !entry.variant || !v) &&
                (entry.size.toLowerCase() === s.toLowerCase() || !entry.size || !s)
            );
            if (fallbackEntry) {
              fallbackEntry.ordered += qty;
            }
          }
        }

        availableVariantStocks = Array.from(stockMap.values())
          .map((entry) => ({
            variant: entry.variant,
            size: entry.size,
            available: Math.min(
              totalAvail,
              Math.max(0, entry.purchased - entry.ordered)
            ),
          }))
          .filter((entry) => entry.available > 0);
      }

      if (availableVariantStocks.length === 0) {
        const variants = parseTags(row.variant);
        const sizes = parseTags(row.size);
        const vList = variants.length > 0 ? variants : [''];
        const sList = sizes.length > 0 ? sizes : [''];

        for (const v of vList) {
          for (const s of sList) {
            availableVariantStocks.push({
              variant: v,
              size: s,
              available: totalAvail,
            });
          }
        }
      }

      return {
        ...row,
        available_variant_stocks: availableVariantStocks,
      };
    });

    const data = lowStock
      ? enrichedRows.filter(
        row => ['READY_STOCK', 'BOTH'].includes(row.stock_mode) && row.stock_quantity - row.reserved_quantity <= row.low_stock_threshold,
      )
      : enrichedRows;

    return { data, total: lowStock ? data.length : total, page, limit };
  }

  async findMovements(product_id: number) {
    return this.prisma.inventory_movement.findMany({
      where: { product_id },
      orderBy: { created_at: 'desc' },
      take: 100,
      include: { user: { select: { name: true } } },
    });
  }

  async create(body: any, user_id?: number) {
    if (body.sku) {
      const duplicate = await this.prisma.product.findFirst({ where: { sku: { equals: body.sku, mode: 'insensitive' } } });
      if (duplicate) throw new ConflictException(`SKU ${body.sku} sudah digunakan oleh ${duplicate.name}.`);
    }

    const {
      periodId_option,
      stockMode_option,
      ...raw
    } = body;

    const variant = raw.variant !== undefined ? raw.variant : raw.variation;
    const size = raw.size !== undefined ? raw.size : null;
    const rawImageUrls = raw.image_urls !== undefined ? raw.image_urls : raw.imageUrls;
    const rawImageUrl = raw.image_url !== undefined ? raw.image_url : raw.imageUrl;

    let imageUrls: string[] = [];
    if (Array.isArray(rawImageUrls)) {
      imageUrls = rawImageUrls.filter(Boolean).map(String);
    } else if (rawImageUrl) {
      imageUrls = [String(rawImageUrl).trim()];
    }

    const primaryImage = imageUrls.length > 0 ? imageUrls[0] : (rawImageUrl ? String(rawImageUrl).trim() : null);

    const variantPrices = raw.variant_prices !== undefined ? raw.variant_prices : raw.variantPrices;

    const data: any = {
      sku: raw.sku ? String(raw.sku).trim() : sequence('SKU'),
      name: String(raw.name || '').trim(),
      category: raw.category ? String(raw.category).trim() : null,
      brand_name: raw.brand_name || raw.brandName ? String(raw.brand_name || raw.brandName).trim() : null,
      variant: variant ? String(variant).trim() : null,
      size: size ? String(size).trim() : null,
      store_location: raw.store_location || raw.storeLocation ? String(raw.store_location || raw.storeLocation).trim() : null,
      product_url: raw.product_url || raw.productUrl ? String(raw.product_url || raw.productUrl).trim() : null,
      image_url: primaryImage,
      image_urls: imageUrls,
      default_currency: 'IDR',
      stock_mode: raw.stock_mode || raw.stockMode || 'EVENT',
      stock_quantity: Number(raw.stock_quantity ?? raw.stockQuantity ?? 0),
      buy_price: Number(raw.buy_price ?? raw.buyPrice ?? 0),
      selling_price: Number(raw.selling_price ?? raw.sellingPrice ?? 0),
      variant_prices: variantPrices !== undefined ? variantPrices : null,
      low_stock_threshold: Number(raw.low_stock_threshold ?? raw.lowStockThreshold ?? 0),
      notes: raw.notes ? String(raw.notes).trim() : null,
      period_id: raw.period_id || raw.periodId ? Number(raw.period_id || raw.periodId) : null,
      is_active: (raw.is_active !== undefined ? raw.is_active : raw.isActive) !== undefined ? Boolean(raw.is_active ?? raw.isActive) : true,
    };

    return this.prisma.$transaction(async tx => {
      const product = await tx.product.create({ data });

      if (data.stock_quantity > 0) {
        await tx.inventory_movement.create({
          data: {
            product_id: product.id,
            movement_type: 'INITIAL',
            quantity: data.stock_quantity,
            balance_after: data.stock_quantity,
            reference_type: 'PRODUCT',
            reference_id: String(product.id),
            notes: 'Stok awal produk.',
            user_id,
          },
        });
      }
      return product;
    });
  }

  async update(id: number, body: any, user_id?: number) {
    if (body.sku) {
      const duplicate = await this.prisma.product.findFirst({
        where: { id: { not: id }, sku: { equals: body.sku, mode: 'insensitive' } },
      });
      if (duplicate) throw new ConflictException(`SKU ${body.sku} sudah digunakan oleh ${duplicate.name}.`);
    }

    const {
      stock_quantity,
      stockQuantity,
      periodId_option,
      stockMode_option,
      ...raw
    } = body;

    const brandName = raw.brand_name !== undefined ? raw.brand_name : raw.brandName;
    const variant = raw.variant !== undefined ? raw.variant : raw.variation;
    const size = raw.size !== undefined ? raw.size : undefined;
    const storeLocation = raw.store_location !== undefined ? raw.store_location : raw.storeLocation;
    const productUrl = raw.product_url !== undefined ? raw.product_url : raw.productUrl;
    const rawImageUrls = raw.image_urls !== undefined ? raw.image_urls : raw.imageUrls;
    const imageUrl = raw.image_url !== undefined ? raw.image_url : raw.imageUrl;
    const stockMode = raw.stock_mode !== undefined ? raw.stock_mode : raw.stockMode;
    const buyPrice = raw.buy_price !== undefined ? raw.buy_price : raw.buyPrice;
    const sellingPrice = raw.selling_price !== undefined ? raw.selling_price : raw.sellingPrice;
    const lowStockThreshold = raw.low_stock_threshold !== undefined ? raw.low_stock_threshold : raw.lowStockThreshold;
    const variantPrices = raw.variant_prices !== undefined ? raw.variant_prices : raw.variantPrices;
    const periodId = raw.period_id !== undefined ? raw.period_id : raw.periodId;
    const isActive = raw.is_active !== undefined ? raw.is_active : raw.isActive;

    let resolvedImageUrls: string[] | undefined;
    let resolvedImageUrl: string | null | undefined;
    if (rawImageUrls !== undefined) {
      resolvedImageUrls = Array.isArray(rawImageUrls) ? rawImageUrls.filter(Boolean).map(String) : [];
      resolvedImageUrl = resolvedImageUrls.length > 0
        ? resolvedImageUrls[0]
        : (imageUrl !== undefined ? (imageUrl ? String(imageUrl).trim() : null) : null);
    } else if (imageUrl !== undefined) {
      resolvedImageUrl = imageUrl ? String(imageUrl).trim() : null;
      resolvedImageUrls = resolvedImageUrl ? [resolvedImageUrl] : [];
    }

    const data: any = {
      default_currency: 'IDR',
      ...(raw.sku !== undefined ? { sku: String(raw.sku).trim() } : {}),
      ...(raw.name !== undefined ? { name: String(raw.name).trim() } : {}),
      ...(raw.category !== undefined ? { category: raw.category ? String(raw.category).trim() : null } : {}),
      ...(brandName !== undefined ? { brand_name: brandName ? String(brandName).trim() : null } : {}),
      ...(variant !== undefined ? { variant: variant ? String(variant).trim() : null } : {}),
      ...(size !== undefined ? { size: size ? String(size).trim() : null } : {}),
      ...(storeLocation !== undefined ? { store_location: storeLocation ? String(storeLocation).trim() : null } : {}),
      ...(productUrl !== undefined ? { product_url: productUrl ? String(productUrl).trim() : null } : {}),
      ...(resolvedImageUrl !== undefined ? { image_url: resolvedImageUrl } : {}),
      ...(resolvedImageUrls !== undefined ? { image_urls: resolvedImageUrls } : {}),
      ...(stockMode !== undefined ? { stock_mode: stockMode } : {}),
      ...(buyPrice !== undefined ? { buy_price: Number(buyPrice || 0) } : {}),
      ...(sellingPrice !== undefined ? { selling_price: Number(sellingPrice || 0) } : {}),
      ...(variantPrices !== undefined ? { variant_prices: variantPrices } : {}),
      ...(lowStockThreshold !== undefined ? { low_stock_threshold: Number(lowStockThreshold || 0) } : {}),
      ...(raw.notes !== undefined ? { notes: raw.notes ? String(raw.notes).trim() : null } : {}),
      ...(periodId !== undefined ? { period_id: periodId ? Number(periodId) : null } : {}),
      ...(isActive !== undefined ? { is_active: Boolean(isActive) } : {}),
    };

    return this.prisma.$transaction(async tx => {
      await tx.product.update({
        where: { id },
        data,
      });

      if (stock_quantity !== undefined) {
        return this.stockService.adjustStock(tx, id, Number(stock_quantity), user_id, 'Penyesuaian stok melalui form produk.');
      }
      return tx.product.findUniqueOrThrow({ where: { id } });
    });
  }

  async remove(id: number, user_id?: number) {
    return this.prisma.product.update({
      where: { id },
      data: { deleted_at: new Date(), deleted_by_id: user_id },
    });
  }
}
