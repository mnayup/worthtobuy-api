import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../config/prisma/prisma.service';
import { FeeService } from '../shared/fee.service';
import { StockService } from '../shared/stock.service';
import { RefundService } from '../shared/refund.service';
import { InvoiceCalcService } from '../shared/invoice-calc.service';
import { sequence } from '../../common/utils/http.utils';
import { subtotalIdr, calculateOrderTotals } from './helpers/orders-calculation.helper';
import { buildOrdersWhereClause } from './helpers/orders-query.helper';
import { createOrderItemWithProduct } from './helpers/order-item-creator.helper';

@Injectable()
export class OrdersService {
  constructor(
    private prisma: PrismaService,
    private feeService: FeeService,
    private stockService: StockService,
    private refundService: RefundService,
    private invoiceCalcService: InvoiceCalcService,
  ) { }

  async getFeePreview(amount: number, mode: string = 'AUTO_CUSTOMER') {
    const isReseller = mode === 'AUTO_RESELLER';
    const rules = await this.feeService.getFeeRules(isReseller ? 'RESELLER' : 'CUSTOMER');
    return {
      amount,
      ...this.feeService.calculateServiceFee(amount, rules),
      rules,
    };
  }

  async getSummary() {
    const counts = await this.prisma.order.groupBy({
      by: ['status'],
      where: { deleted_at: null },
      _count: { id: true },
    });
    const total = await this.prisma.order.count({ where: { deleted_at: null } });
    const summary: Record<string, number> = { TOTAL: total };
    for (const c of counts) {
      summary[c.status] = c._count.id;
    }
    return summary;
  }

  async findAll(query: any) {
    const page = Math.max(1, Number(query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit || 10)));
    const skip = (page - 1) * limit;
    const where = buildOrdersWhereClause(query);

    const [data, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        skip,
        take: limit,
        orderBy: { order_date: 'desc' },
        include: {
          customer: {
            include: {
              whatsapp_group: true,
            },
          },
          period: true,
          items: { include: { product: true } },
          invoice_links: { include: { invoice: true } },
          admin: { select: { name: true } },
        },
      }),
      this.prisma.order.count({ where }),
    ]);

    return { data, total, page, limit };
  }

  async findOne(id: number) {
    return this.prisma.order.findFirstOrThrow({
      where: { id, deleted_at: null },
      include: {
        customer: true,
        period: true,
        items: {
          include: {
            product: true,
            purchases: true,
            status_histories: { orderBy: { created_at: 'desc' }, include: { user: { select: { name: true } } } },
          },
        },
        payments: { where: { deleted_at: null } },
        shipments: true,
        refunds: { where: { deleted_at: null } },
        invoice_links: { include: { invoice: true } },
        admin: { select: { name: true } },
      },
    });
  }

  async create(body: any, user_id?: number) {
    const period_id = body.period_id ? Number(body.period_id) : body.periodId ? Number(body.periodId) : null;
    const order_date = body.order_date || body.orderDate || new Date();

    const period = period_id
      ? await this.prisma.jastip_period.findUnique({ where: { id: period_id } })
      : null;
    if (period) {
      if (period.status !== 'OPEN') {
        throw new BadRequestException(`Event "${period.name}" is not open (status: ${period.status}). Orders can only be created for open events.`);
      }
      if (order_date) {
        if (period.code !== 'READY-STOCK' && period.order_close_at && new Date(order_date) > new Date(period.order_close_at)) {
          throw new BadRequestException('Order date cannot be later than event order closing date.');
        }
      }
    }

    const customer_id = body.customer_id ? Number(body.customer_id) : body.customerId ? Number(body.customerId) : null;
    const customer = customer_id
      ? await this.prisma.customer.findUnique({ where: { id: customer_id } })
      : null;
    const isPriorityCustomer = customer?.segment === 'PRIORITY';
    const isLiveOrReadyPeriod =
      period?.type === 'LIVE_SHOPPING' || period?.code === 'READY-STOCK';

    const service_fee_mode = (body.service_fee_mode || body.serviceFeeMode || 'AUTO_CUSTOMER') as any;
    const isReseller = service_fee_mode === 'AUTO_RESELLER';
    const isAuto = service_fee_mode === 'AUTO' || service_fee_mode === 'AUTO_CUSTOMER' || isReseller;
    const rules = await this.feeService.getFeeRules(isReseller ? 'RESELLER' : 'CUSTOMER');
    const itemsList = body.items || [];
    const automatic = this.feeService.calculateItemsServiceFee(itemsList, rules);
    const resolvedServiceFee = isAuto ? automatic.fee : (body.service_fee ?? body.serviceFee ?? 0);

    const rawAdditionalFees = body.additional_fees ?? body.additionalFees;
    let computedAdditionalFee = body.additional_fee ?? body.additionalFee ?? 0;
    if (Array.isArray(rawAdditionalFees) && rawAdditionalFees.length > 0) {
      computedAdditionalFee = rawAdditionalFees.reduce(
        (sum: number, f: any) => sum + Number(f.amount || 0),
        0
      );
    }

    const totals = calculateOrderTotals(
      {
        ...body,
        service_fee: resolvedServiceFee,
        additional_fee: computedAdditionalFee,
      },
      body.items || []
    );

    const initialDefaultStatus = isPriorityCustomer
      ? isLiveOrReadyPeriod
        ? 'WAITING_SETTLEMENT'
        : 'WAITING_PURCHASE'
      : 'NEW';

    // Validate target_invoice_id BEFORE creating the order to prevent adding to an already-packed invoice
    const targetInvoiceId = body.target_invoice_id || body.targetInvoiceId;
    let validTargetInvoiceId: number | null = null;
    if (targetInvoiceId) {
      const invId = Number(targetInvoiceId);
      const existingInv = await this.prisma.invoice.findFirst({
        where: {
          id: invId,
          customer_id: customer_id!,
          deleted_at: null,
          status: { not: 'CANCELLED' },
        },
        include: {
          orders: { select: { order_id: true } },
        },
      });
      if (!existingInv) {
        throw new BadRequestException(
          'Invoice tujuan tidak ditemukan atau tidak sesuai dengan pelanggan.'
        );
      }
      const invOrderIds = existingInv.orders.map((o) => o.order_id);
      if (invOrderIds.length > 0) {
        const invShipments = await this.prisma.shipment.findMany({
          where: {
            OR: [
              { order_id: { in: invOrderIds } },
              { shipment_orders: { some: { order_id: { in: invOrderIds } } } },
            ],
          },
        });
        const hasPackedShipment = invShipments.some(
          (s) =>
            [
              'PACKED',
              'READY',
              'WAITING_SETTLEMENT',
              'HANDED_TO_COURIER',
              'IN_TRANSIT',
              'DELIVERED',
            ].includes(s.status) || Boolean(s.packed_at)
        );
        if (hasPackedShipment) {
          throw new BadRequestException(
            `Tidak dapat menambahkan pesanan baru ke invoice ${existingInv.invoice_number} karena pengiriman dari invoice tersebut sudah dipacking. Silakan buat pesanan baru dengan invoice terpisah (Anda tetap dapat menggabungkan pengiriman melalui menu Shipment).`
          );
        }
      }
      validTargetInvoiceId = invId;
    }

    const data = await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          order_number: body.order_number || body.orderNumber || sequence('ORD'),
          order_date: new Date(order_date),
          period_id: period_id!,
          customer_id: customer_id!,
          admin_id: body.admin_id || body.adminId || user_id,
          status: body.status || initialDefaultStatus,
          currency_code: body.currency_code || body.currencyCode || 'IDR',
          exchange_rate: Number(body.exchange_rate ?? body.exchangeRate ?? 1),
          ...totals,
          additional_fees: rawAdditionalFees || null,
          service_fee_mode,
          customer_notes: body.customer_notes || body.customerNotes || null,
          internal_notes: body.internal_notes || body.internalNotes || null,
          due_date: body.due_date || body.dueDate ? new Date(body.due_date || body.dueDate) : null,
        },
      });

      const createdProductsMap = new Map<string, number>();
      const savedItems: any[] = [];
      for (const item of body.items || []) {
        const createdItem = await createOrderItemWithProduct(
          tx,
          item,
          order.id,
          period_id,
          user_id,
          this.stockService,
          createdProductsMap
        );
        savedItems.push(createdItem);
      }

      if (savedItems.length > 0) {
        const resolvedAutoFee = isAuto
          ? this.feeService.calculateItemsServiceFee(savedItems, rules).fee
          : Number(resolvedServiceFee || 0);
        const syncedTotals = calculateOrderTotals(
          {
            ...body,
            service_fee: resolvedAutoFee,
            additional_fee: computedAdditionalFee,
          },
          savedItems
        );
        await tx.order.update({
          where: { id: order.id },
          data: {
            product_subtotal_foreign: syncedTotals.product_subtotal_foreign,
            product_subtotal_idr: syncedTotals.product_subtotal_idr,
            service_fee: syncedTotals.service_fee,
            total_bill: syncedTotals.total_bill,
            outstanding_amount: syncedTotals.outstanding_amount,
          },
        });
      }

      return tx.order.findUniqueOrThrow({
        where: { id: order.id },
        include: { customer: true, period: true, items: { include: { product: true } } },
      });
    });

    // If an existing unpacked invoice was selected, attach this order to it
    let attachedInvoiceId: number | null = null;
    if (validTargetInvoiceId) {
      attachedInvoiceId = validTargetInvoiceId;
      await this.prisma.invoice_order.create({
        data: {
          invoice_id: validTargetInvoiceId,
          order_id: data.id,
          snapshot_amount: data.total_bill,
        },
      });
    }

    // Optional initial DP / payment entered together when creating the order
    const initialPaymentAmount = Number(
      body.initial_payment_amount ?? body.initialPaymentAmount ?? body.dp_amount ?? body.dpAmount ?? 0
    );
    if (initialPaymentAmount > 0) {
      await this.prisma.payment.create({
        data: {
          payment_number: sequence('PAY'),
          order_id: data.id,
          invoice_id: attachedInvoiceId,
          payment_date: new Date(order_date),
          amount: initialPaymentAmount,
          method:
            body.initial_payment_method ||
            body.initialPaymentMethod ||
            'BANK_TRANSFER',
          status: 'VERIFIED',
          proof_url:
            body.initial_payment_proof_url ||
            body.initialPaymentProofUrl ||
            null,
          verified_by_id: user_id || null,
          notes: 'DP / Pembayaran awal saat pembuatan pesanan.',
        },
      });
    }

    if (attachedInvoiceId) {
      await this.invoiceCalcService.refreshInvoicePayment(attachedInvoiceId);
    } else if (initialPaymentAmount > 0) {
      await this.invoiceCalcService.refreshOrderPayment(data.id);
    }

    await this.prisma.notification.create({
      data: {
        type: 'ORDER',
        title: 'Pesanan baru dicatat',
        message: `${data.order_number} • ${data.customer.full_name} • ${data.items.length} item • Total Rp${Number(data.total_bill).toLocaleString('id-ID')}`,
        link: '/orders',
      },
    });

    const isPriority = data.customer?.segment === 'PRIORITY';
    const allItemsFromStock =
      period?.code === 'READY-STOCK' ||
      (data.items.length > 0 &&
        data.items.every(
          (it) =>
            it.source_type === 'READY_STOCK' ||
            it.purchase_status === 'PURCHASED' ||
            it.product?.stock_mode === 'READY_STOCK'
        ));

    if (allItemsFromStock) {
      // Orders fulfilled entirely from stock: skip Purchases and go directly to Shipment if VIP or DP paid
      if (isPriority || initialPaymentAmount > 0 || ['PURCHASED', 'WAITING_SETTLEMENT', 'READY_TO_SHIP'].includes(data.status)) {
        await this.invoiceCalcService.ensureShipmentForOrder(data.id);
      }
    } else {
      if (isPriority || initialPaymentAmount > 0 || ['PURCHASED', 'WAITING_PURCHASE'].includes(data.status)) {
        await this.invoiceCalcService.ensurePurchasesForOrder(data.id);
      }
      if (['PURCHASED', 'READY_TO_SHIP'].includes(data.status)) {
        await this.invoiceCalcService.ensureShipmentForOrder(data.id);
      }
    }

    return this.findOne(data.id);
  }

  async update(id: number, body: any, user_id?: number) {
    const current = await this.prisma.order.findUniqueOrThrow({
      where: { id },
      include: { items: true, invoice_links: true, customer: true },
    });

    const checkPeriodId = body.period_id || body.periodId || current.period_id;
    const checkOrderDate = body.order_date || body.orderDate || current.order_date;
    if (checkPeriodId && checkOrderDate) {
      const period = await this.prisma.jastip_period.findUnique({ where: { id: Number(checkPeriodId) } });
      if (period?.code !== 'READY-STOCK' && period?.order_close_at && new Date(checkOrderDate) > new Date(period.order_close_at)) {
        throw new BadRequestException('Order date cannot be later than event order closing date.');
      }
    }

    const items = body.items || current.items;
    const service_fee_mode = body.service_fee_mode ?? body.serviceFeeMode ?? current.service_fee_mode;
    const isReseller = service_fee_mode === 'AUTO_RESELLER';
    const isAuto = service_fee_mode === 'AUTO' || service_fee_mode === 'AUTO_CUSTOMER' || isReseller;
    const rules = await this.feeService.getFeeRules(isReseller ? 'RESELLER' : 'CUSTOMER');
    const automatic = this.feeService.calculateItemsServiceFee(items, rules);
    const resolvedServiceFee = isAuto
      ? automatic.fee
      : (body.service_fee ?? body.serviceFee ?? current.service_fee);

    const customerShipping =
      body.customer_shipping !== undefined
        ? Number(body.customer_shipping)
        : body.customerShipping !== undefined
        ? Number(body.customerShipping)
        : Number(current.customer_shipping);

    const localShipping =
      body.local_shipping !== undefined
        ? Number(body.local_shipping)
        : body.localShipping !== undefined
        ? Number(body.localShipping)
        : Number(current.local_shipping);

    const rawAdditionalFees = body.additional_fees !== undefined ? body.additional_fees : body.additionalFees;
    let additionalFee =
      body.additional_fee !== undefined
        ? Number(body.additional_fee)
        : body.additionalFee !== undefined
        ? Number(body.additionalFee)
        : Number(current.additional_fee);

    if (rawAdditionalFees !== undefined) {
      if (Array.isArray(rawAdditionalFees) && rawAdditionalFees.length > 0) {
        additionalFee = rawAdditionalFees.reduce(
          (sum: number, f: any) => sum + Number(f.amount || 0),
          0
        );
      } else if (rawAdditionalFees === null || (Array.isArray(rawAdditionalFees) && rawAdditionalFees.length === 0)) {
        additionalFee = 0;
      }
    }

    const discount =
      body.discount !== undefined
        ? Number(body.discount)
        : Number(current.discount);

    const totals = calculateOrderTotals(
      {
        ...current,
        ...body,
        service_fee: resolvedServiceFee,
        customer_shipping: customerShipping,
        customerShipping,
        local_shipping: localShipping,
        localShipping,
        additional_fee: additionalFee,
        additionalFee,
        discount,
      },
      items
    );

    const updateData: any = {
      ...totals,
      service_fee_mode,
    };
    if (rawAdditionalFees !== undefined) {
      updateData.additional_fees = rawAdditionalFees || null;
    }
    if (body.order_number !== undefined || body.orderNumber !== undefined) {
      updateData.order_number = String(body.order_number ?? body.orderNumber).trim();
    }
    if (body.order_date !== undefined || body.orderDate !== undefined) {
      updateData.order_date = new Date(body.order_date ?? body.orderDate);
    }
    if (body.due_date !== undefined || body.dueDate !== undefined) {
      const d = body.due_date ?? body.dueDate;
      updateData.due_date = d ? new Date(d) : null;
    }
    if (body.period_id !== undefined || body.periodId !== undefined) {
      const p = body.period_id ?? body.periodId;
      if (p) updateData.period_id = Number(p);
    }
    if (body.customer_id !== undefined || body.customerId !== undefined) {
      const c = body.customer_id ?? body.customerId;
      if (c) updateData.customer_id = Number(c);
    }
    if (body.admin_id !== undefined || body.adminId !== undefined) {
      const a = body.admin_id ?? body.adminId;
      updateData.admin_id = a ? Number(a) : null;
    }
    if (body.status !== undefined) {
      updateData.status = body.status;
    }
    if (body.customer_notes !== undefined || body.customerNotes !== undefined) {
      updateData.customer_notes = (body.customer_notes ?? body.customerNotes) || null;
    }
    if (body.internal_notes !== undefined || body.internalNotes !== undefined) {
      updateData.internal_notes = (body.internal_notes ?? body.internalNotes) || null;
    }
    if (body.currency_code !== undefined || body.currencyCode !== undefined) {
      updateData.currency_code = body.currency_code ?? body.currencyCode ?? 'IDR';
    }
    if (body.exchange_rate !== undefined || body.exchangeRate !== undefined) {
      updateData.exchange_rate = Number(body.exchange_rate ?? body.exchangeRate ?? 1);
    }

    const isCancelling =
      updateData.status === 'CANCELLED' && current.status !== 'CANCELLED';

    const data = await this.prisma.$transaction(async (tx) => {
      if (isCancelling && !body.items) {
        for (const oldItem of current.items) {
          if (
            oldItem.source_type === 'READY_STOCK' &&
            oldItem.product_id &&
            !['UNAVAILABLE', 'SHIPPED', 'DELIVERED'].includes(oldItem.fulfillment_status)
          ) {
            await this.stockService.releaseReadyStock(
              tx,
              oldItem.product_id,
              oldItem.quantity,
              user_id,
              String(oldItem.id),
              'Stok dilepas karena pesanan dibatalkan.'
            );
            await tx.order_item.update({
              where: { id: oldItem.id },
              data: { fulfillment_status: 'UNAVAILABLE', status_updated_at: new Date() },
            });
          }
        }
      }

      if (body.items) {
        for (const oldItem of current.items) {
          if (oldItem.source_type === 'READY_STOCK' && oldItem.product_id && !['UNAVAILABLE', 'SHIPPED', 'DELIVERED'].includes(oldItem.fulfillment_status)) {
            await this.stockService.releaseReadyStock(tx, oldItem.product_id, oldItem.quantity, user_id, String(oldItem.id), 'Reservasi dilepas karena pembaruan pesanan.');
          }
        }
        await tx.order_item.deleteMany({ where: { order_id: id } });

        const createdProductsMap = new Map<string, number>();
        const savedUpdateItems: any[] = [];
        for (const item of body.items) {
          const createdItem = await createOrderItemWithProduct(
            tx,
            isCancelling ? { ...item, fulfillment_status: 'UNAVAILABLE' } : item,
            id,
            updateData.period_id || current.period_id,
            user_id,
            this.stockService,
            createdProductsMap
          );
          savedUpdateItems.push(createdItem);
        }

        const syncedFee = isAuto
          ? this.feeService.calculateItemsServiceFee(savedUpdateItems, rules).fee
          : Number(resolvedServiceFee || 0);
        const syncedTotals = calculateOrderTotals(
          {
            ...current,
            ...body,
            service_fee: syncedFee,
            customer_shipping: customerShipping,
            customerShipping,
            local_shipping: localShipping,
            localShipping,
            additional_fee: additionalFee,
            additionalFee,
            discount,
          },
          savedUpdateItems
        );
        Object.assign(updateData, syncedTotals);

        if (isCancelling) {
          const newlyCreatedItems = await tx.order_item.findMany({ where: { order_id: id } });
          for (const newItem of newlyCreatedItems) {
            if (newItem.source_type === 'READY_STOCK' && newItem.product_id) {
              await this.stockService.releaseReadyStock(
                tx,
                newItem.product_id,
                newItem.quantity,
                user_id,
                String(newItem.id),
                'Stok dilepas karena pesanan dibatalkan.'
              );
            }
          }
        }
      }

      const updated = await tx.order.update({
        where: { id },
        data: updateData,
        include: { customer: true, period: true, items: { include: { product: true } }, invoice_links: true },
      });

      if (updated.invoice_links?.length) {
        await tx.invoice_order.updateMany({
          where: { order_id: id },
          data: { snapshot_amount: updated.total_bill },
        });
      }

      if (
        body.customer_shipping !== undefined ||
        body.customerShipping !== undefined
      ) {
        const unpackedShips = await tx.shipment.findMany({
          where: {
            actual_shipping_cost: null,
            packed_at: null,
            OR: [
              { order_id: id },
              { shipment_orders: { some: { order_id: id } } },
            ],
          },
          include: {
            order: { select: { id: true, customer_shipping: true } },
            shipment_orders: { include: { order: { select: { id: true, customer_shipping: true } } } },
          },
        });
        for (const sh of unpackedShips) {
          const ordMap = new Map<number, number>();
          if (sh.order) ordMap.set(sh.order.id, Number(sh.order.customer_shipping || 0));
          for (const so of sh.shipment_orders || []) {
            if (so.order) ordMap.set(so.order.id, Number(so.order.customer_shipping || 0));
          }
          const sumShipping = Array.from(ordMap.values()).reduce((s, v) => s + v, 0);
          await tx.shipment.update({
            where: { id: sh.id },
            data: { shipping_cost: sumShipping },
          });
        }
      }

      return updated;
    });

    if (data.status !== 'CANCELLED') {
      if (data.invoice_links?.length) {
        for (const link of data.invoice_links) {
          if (link.invoice_id) {
            await this.invoiceCalcService.refreshInvoicePayment(link.invoice_id, {
              revertCustomerCheck: true,
            });
          }
        }
      } else {
        await this.invoiceCalcService.refreshOrderPayment(id);
      }

      const isPriority = data.customer?.segment === 'PRIORITY';
      const allItemsFromStock =
        data.period?.code === 'READY-STOCK' ||
        (data.items.length > 0 &&
          data.items.every(
            (it) =>
              it.source_type === 'READY_STOCK' ||
              it.purchase_status === 'PURCHASED' ||
              it.product?.stock_mode === 'READY_STOCK'
          ));

      if (allItemsFromStock) {
        if (
          isPriority ||
          Number(data.paid_amount || 0) > 0 ||
          ['PURCHASED', 'WAITING_SETTLEMENT', 'READY_TO_SHIP'].includes(data.status)
        ) {
          await this.invoiceCalcService.ensureShipmentForOrder(data.id);
        }
      } else {
        if (
          isPriority ||
          Number(data.paid_amount || 0) > 0 ||
          ['PURCHASED', 'WAITING_PURCHASE'].includes(data.status)
        ) {
          await this.invoiceCalcService.ensurePurchasesForOrder(data.id);
        }
        if (['PURCHASED', 'READY_TO_SHIP'].includes(data.status)) {
          await this.invoiceCalcService.ensureShipmentForOrder(data.id);
        }
      }
    }

    return data;
  }

  async updateStatus(id: number, status: string, user_id?: number) {
    if (!status) {
      throw new BadRequestException('Status pesanan wajib diisi.');
    }

    const current = await this.prisma.order.findUniqueOrThrow({
      where: { id },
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
        items: true,
      },
    });

    const activeInvoiceLink = (current.invoice_links || []).find(
      (l) => l.invoice && !l.invoice.deleted_at && l.invoice.status !== 'CANCELLED'
    );
    const invoice = activeInvoiceLink?.invoice;

    const isFullPaymentInvoice =
      invoice &&
      (invoice.billing_model === 'FULL_PAYMENT' ||
        invoice.status === 'PAID' ||
        Number(invoice.outstanding_amount || 0) <= 0);

    const isZeroOutstandingOrder = Number(current.outstanding_amount || 0) <= 0;

    // Manual status override is permitted specifically for Full Payment cases (or when order is already fully paid)
    if (!isFullPaymentInvoice && !isZeroOutstandingOrder) {
      throw new BadRequestException(
        'Perubahan status manual hanya diizinkan untuk pesanan dengan skema Full Payment / tagihan yang telah lunas.'
      );
    }

    // When advancing to READY_TO_SHIP manually, ensure active items are marked AVAILABLE
    if (status === 'READY_TO_SHIP') {
      await this.prisma.order_item.updateMany({
        where: {
          order_id: id,
          fulfillment_status: { notIn: ['AVAILABLE', 'UNAVAILABLE', 'SHIPPED', 'DELIVERED'] },
        },
        data: {
          fulfillment_status: 'AVAILABLE',
          purchase_status: 'PURCHASED',
          status_updated_at: new Date(),
        },
      });
    }

    const updated = await this.prisma.order.update({
      where: { id },
      data: { status: status as any },
      include: {
        customer: true,
        period: true,
        items: { include: { product: true } },
        invoice_links: true,
      },
    });

    if (['READY_TO_SHIP', 'SHIPPED', 'PURCHASED'].includes(status)) {
      await this.invoiceCalcService.ensureShipmentForOrder(id);
    }

    return updated;
  }

  async remove(id: number, user_id?: number) {
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id },
      include: {
        items: true,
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

    const directPaid = Number(order.paid_amount || 0);
    const verifiedOrderPayments = (order.payments || []).reduce(
      (sum, p) => sum + Number(p.amount || 0),
      0
    );
    const activeInvoiceLink = (order.invoice_links || []).find(
      (l) => l.invoice && !l.invoice.deleted_at && l.invoice.status !== 'CANCELLED'
    );
    const invoice = activeInvoiceLink?.invoice;
    const invoicePaid = invoice
      ? Number(invoice.paid_amount || 0) + Number(invoice.deposit_amount || 0)
      : 0;
    const verifiedInvoicePayments = (invoice?.payments || []).reduce(
      (sum, p) => sum + Number(p.amount || 0),
      0
    );

    const isDpPaid =
      directPaid > 0 ||
      verifiedOrderPayments > 0 ||
      invoicePaid > 0 ||
      verifiedInvoicePayments > 0 ||
      !['NEW', 'WAITING_DP'].includes(order.status);

    if (isDpPaid) {
      throw new BadRequestException(
        `Pesanan ${order.order_number} tidak dapat dihapus karena sudah memiliki pembayaran DP atau sedang berjalan dalam proses transaksi.`
      );
    }

    for (const item of order.items) {
      if (item.source_type === 'READY_STOCK' && item.product_id && !['UNAVAILABLE', 'SHIPPED', 'DELIVERED'].includes(item.fulfillment_status)) {
        await this.stockService.releaseReadyStock(this.prisma, item.product_id, item.quantity, user_id, String(item.id), 'Stok dilepas karena pesanan dihapus.');
      }
    }

    await this.prisma.order.update({
      where: { id },
      data: { deleted_at: new Date(), deleted_by_id: user_id },
    });

    if (order.invoice_links?.[0]?.invoice_id) {
      await this.invoiceCalcService.refreshInvoicePayment(order.invoice_links[0].invoice_id);
    }
    return { success: true };
  }
}
