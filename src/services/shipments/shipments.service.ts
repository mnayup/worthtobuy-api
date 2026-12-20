import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../config/prisma/prisma.service';
import { StockService } from '../shared/stock.service';
import { RefundService } from '../shared/refund.service';
import { InvoiceCalcService } from '../shared/invoice-calc.service';
import { UploadsService } from '../uploads/uploads.service';
import { cleanShipmentData } from './helpers/shipment-cleaner.helper';
import { processShippingCostVariance } from './helpers/shipment-variance.helper';
import {
  isOrderFullyPaid,
  validateShipmentPaymentPreconditions,
  validateShipmentTransition,
} from './helpers/shipment-sync.helper';
import {
  buildItemsToPackSummary,
  ensureShipmentForOrderHelper,
  sanitizeShipmentPayloadActiveItems,
} from '../shared/helpers/order-fulfillment.helper';

@Injectable()
export class ShipmentsService {
  constructor(
    private prisma: PrismaService,
    private stockService: StockService,
    private refundService: RefundService,
    private invoiceCalcService: InvoiceCalcService,
    private uploadsService: UploadsService,
  ) { }

  private async syncItems(order_id: number, shipmentStatus: string, user_id?: number) {
    const isDelivered = shipmentStatus === 'DELIVERED' || shipmentStatus === 'COMPLETED';
    const isShipped = ['HANDED_TO_COURIER', 'IN_TRANSIT', 'SHIPPED'].includes(shipmentStatus);
    const nextStatus = isDelivered ? 'DELIVERED' : isShipped ? 'SHIPPED' : null;

    if (!nextStatus) {
      if (shipmentStatus === 'WAITING_SETTLEMENT') {
        await this.prisma.order.update({
          where: { id: order_id },
          data: { status: 'WAITING_SETTLEMENT' },
        });
      }
      return;
    }

    const items = await this.prisma.order_item.findMany({ where: { order_id } });
    await this.prisma.$transaction(async (tx) => {
      for (const item of items) {
        if (['UNAVAILABLE', 'KEPT'].includes(item.fulfillment_status)) {
          continue;
        }
        if (
          ['SHIPPED', 'DELIVERED'].includes(item.fulfillment_status) &&
          nextStatus === 'SHIPPED'
        ) {
          continue;
        }
        if (
          item.source_type === 'READY_STOCK' &&
          item.product_id &&
          !['SHIPPED', 'DELIVERED'].includes(item.fulfillment_status)
        ) {
          await this.stockService.consumeReadyStock(
            tx,
            item.product_id,
            item.quantity,
            user_id,
            String(item.id)
          );
        }
        await tx.order_item.update({
          where: { id: item.id },
          data: { fulfillment_status: nextStatus as any, status_updated_at: new Date() },
        });
        await tx.item_status_history.create({
          data: {
            order_item_id: item.id,
            from_status: item.fulfillment_status,
            to_status: nextStatus as any,
            notes: `Sinkron dari status pengiriman ${shipmentStatus}.`,
            user_id,
          },
        });
      }
      await tx.order.update({
        where: { id: order_id },
        data: { status: isDelivered ? 'COMPLETED' : 'SHIPPED' },
      });
    });
  }

  private readonly activeItemInclude = {
    where: { fulfillment_status: { notIn: ['UNAVAILABLE', 'KEPT'] as any } },
    include: { product: true },
  };

  private readonly activeShipmentWhere = {
    order: { deleted_at: null },
    OR: [
      { order: { items: { some: { fulfillment_status: { notIn: ['UNAVAILABLE', 'KEPT'] as any } } } } },
      { shipment_orders: { some: { order: { items: { some: { fulfillment_status: { notIn: ['UNAVAILABLE', 'KEPT'] as any } } } } } } },
    ],
  };

  async getSummary() {
    const shipments = await this.prisma.shipment.findMany({
      where: this.activeShipmentWhere,
      select: { status: true },
    });
    const summary: Record<string, number> = {
      TOTAL: shipments.length,
      WAITING_VERIFICATION: 0,
      WAITING_PACKING: 0,
      PACKED: 0,
      READY: 0,
      HANDED_TO_COURIER: 0,
      IN_TRANSIT: 0,
      WAITING_SETTLEMENT: 0,
      DELIVERED: 0,
      FAILED: 0,
      RETURNED: 0,
    };
    shipments.forEach((s) => {
      if (summary[s.status] !== undefined) summary[s.status]++;
    });
    return summary;
  }

  async findAll(query: any) {
    const page = Math.max(1, Number(query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit || 10)));
    const skip = (page - 1) * limit;
    const search = String(query.search || '').trim().slice(0, 100);
    const status = query.status && query.status !== 'ALL' ? String(query.status) : undefined;
    const courierFilter =
      query.courier && query.courier !== 'ALL' ? String(query.courier) : undefined;

    const where: any = {
      AND: [
        this.activeShipmentWhere,
        ...(status ? [{ status }] : []),
        ...(courierFilter ? [{ courier: { contains: courierFilter, mode: 'insensitive' } }] : []),
        ...(search
          ? [{
            OR: [
              { tracking_number: { contains: search, mode: 'insensitive' } },
              { courier: { contains: search, mode: 'insensitive' } },
              { customer: { full_name: { contains: search, mode: 'insensitive' } } },
              { customer: { customer_code: { contains: search, mode: 'insensitive' } } },
              { customer: { whatsapp: { contains: search } } },
              { order: { order_number: { contains: search, mode: 'insensitive' } } },
              { shipment_orders: { some: { order: { order_number: { contains: search, mode: 'insensitive' } } } } },
              { address: { contains: search, mode: 'insensitive' } },
              { service_type: { contains: search, mode: 'insensitive' } },
              { notes: { contains: search, mode: 'insensitive' } },
              {
                order: {
                  items: { some: { fulfillment_status: { notIn: ['UNAVAILABLE', 'KEPT'] as any }, product: { name: { contains: search, mode: 'insensitive' } } } },
                },
              },
              {
                order: {
                  items: {
                    some: { fulfillment_status: { notIn: ['UNAVAILABLE', 'KEPT'] as any }, manual_product_name: { contains: search, mode: 'insensitive' } },
                  },
                },
              },
              {
                shipment_orders: {
                  some: {
                    order: {
                      items: {
                        some: { fulfillment_status: { notIn: ['UNAVAILABLE', 'KEPT'] as any }, product: { name: { contains: search, mode: 'insensitive' } } },
                      },
                    },
                  },
                },
              },
              {
                shipment_orders: {
                  some: {
                    order: {
                      items: {
                        some: { fulfillment_status: { notIn: ['UNAVAILABLE', 'KEPT'] as any }, manual_product_name: { contains: search, mode: 'insensitive' } },
                      },
                    },
                  },
                },
              },
            ],
          }]
          : []),
      ],
    };

    const [data, total] = await Promise.all([
      this.prisma.shipment.findMany({
        where,
        skip,
        take: limit,
        orderBy: { created_at: 'desc' },
        include: {
          customer: true,
          shipping_counter: true,
          order: {
            include: {
              items: this.activeItemInclude,
              payments: {
                where: { deleted_at: null },
                orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
              },
              invoice_links: {
                include: {
                  invoice: {
                    include: {
                      payments: {
                        where: { deleted_at: null },
                        orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
                      },
                    },
                  },
                },
              },
            },
          },
          shipment_orders: {
            include: {
              order: {
                include: {
                  items: this.activeItemInclude,
                  payments: {
                    where: { deleted_at: null },
                    orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
                  },
                  invoice_links: {
                    include: {
                      invoice: {
                        include: {
                          payments: {
                            where: { deleted_at: null },
                            orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      this.prisma.shipment.count({ where }),
    ]);

    return {
      data: data.map((row) => sanitizeShipmentPayloadActiveItems(row)),
      total,
      page,
      limit,
    };
  }

  async findOne(id: number) {
    const shipment = await this.prisma.shipment.findUniqueOrThrow({
      where: { id },
      include: {
        customer: true,
        shipping_counter: true,
        order: {
          include: {
            items: this.activeItemInclude,
            invoice_links: { include: { invoice: true } },
          },
        },
        shipment_orders: {
          include: {
            order: {
              include: {
                items: this.activeItemInclude,
                invoice_links: { include: { invoice: true } },
              },
            },
          },
        },
      },
    });
    return sanitizeShipmentPayloadActiveItems(shipment);
  }

  async create(body: any, user_id?: number) {
    const cleaned = cleanShipmentData(body);
    const status = cleaned.status || 'WAITING_PACKING';
    cleaned.status = status;

    if (cleaned.order_id) {
      const order = await this.prisma.order.findUnique({
        where: { id: cleaned.order_id },
        include: { invoice_links: { include: { invoice: true } } },
      });
      validateShipmentPaymentPreconditions(order, status, cleaned.tracking_number);
    }

    const data = await this.prisma.shipment.create({ data: cleaned });
    if (data.order_id) {
      await this.prisma.shipment_order.upsert({
        where: {
          shipment_id_order_id: {
            shipment_id: data.id,
            order_id: data.order_id,
          },
        },
        create: {
          shipment_id: data.id,
          order_id: data.order_id,
        },
        update: {},
      });
      await this.syncItems(data.order_id, data.status, user_id);
    }
    return data;
  }

  async update(id: number, body: any, user_id?: number) {
    const current = await this.prisma.shipment.findUniqueOrThrow({
      where: { id },
      include: {
        order: {
          include: {
            invoice_links: { include: { invoice: true } },
          },
        },
        shipment_orders: {
          include: {
            order: {
              include: {
                invoice_links: { include: { invoice: true } },
              },
            },
          },
        },
      },
    });

    const cleaned = cleanShipmentData(body);
    let targetStatus = cleaned.status !== undefined ? cleaned.status : current.status;
    if (targetStatus === 'COMPLETED') {
      targetStatus = 'DELIVERED';
      cleaned.status = 'DELIVERED';
    }

    const effectiveCourier = cleaned.courier !== undefined ? cleaned.courier : current.courier || '';
    const isShopee =
      cleaned.shipping_method === 'SHOPEE' ||
      (cleaned.shipping_method === undefined && current.shipping_method === 'SHOPEE') ||
      effectiveCourier.toLowerCase().includes('shopee');

    const isPackingAttempt =
      (cleaned.status === 'PACKED' || targetStatus === 'PACKED' || targetStatus === 'READY') &&
      ['WAITING_VERIFICATION', 'WAITING_PACKING'].includes(current.status);
    const isVerifyToPackingAttempt =
      targetStatus === 'WAITING_PACKING' && current.status === 'WAITING_VERIFICATION';
    const isSetResiAttempt =
      (!isShopee &&
        cleaned.tracking_number !== undefined &&
        String(cleaned.tracking_number).trim() !== '' &&
        cleaned.tracking_number !== current.tracking_number) ||
      (['IN_TRANSIT', 'HANDED_TO_COURIER'].includes(targetStatus) &&
        !['IN_TRANSIT', 'HANDED_TO_COURIER', 'DELIVERED'].includes(current.status));

    if (isPackingAttempt || isSetResiAttempt || isVerifyToPackingAttempt) {
      const allOrdersToCheck = [
        current.order,
        ...(current.shipment_orders || []).map((so) => so.order),
      ].filter(Boolean);

      const hasUnpaidOrder = allOrdersToCheck.some((ord) => !isOrderFullyPaid(ord));
      if (hasUnpaidOrder) {
        if (isVerifyToPackingAttempt) {
          throw new BadRequestException(
            'Pembayaran penuh (Full Payment) belum lunas atau belum terverifikasi. ' +
              'Silakan verifikasi bukti pembayaran terlebih dahulu.'
          );
        }
        if (isPackingAttempt) {
          throw new BadRequestException(
            'Pesanan belum lunas (Full Payment) atau pembayaran belum diverifikasi. ' +
              'Proses packing tidak dapat dilakukan sebelum pembayaran lunas dan terverifikasi.'
          );
        }
        if (isSetResiAttempt) {
          throw new BadRequestException(
            'Pesanan belum lunas (Full Payment) atau pembayaran belum diverifikasi. ' +
              'Penginputan nomor resi tidak dapat dilakukan sebelum pembayaran lunas dan terverifikasi.'
          );
        }
      }
    }

    validateShipmentTransition(targetStatus, current, cleaned);

    if (targetStatus === 'PACKED' && !cleaned.packed_at) {
      cleaned.packed_at = new Date();
    }

    if (isShopee) {
      if (cleaned.tracking_number !== undefined && cleaned.shopee_order_no === undefined) {
        cleaned.shopee_order_no = cleaned.tracking_number;
      }
      if (cleaned.shopee_order_no && !cleaned.tracking_number && !current.tracking_number) {
        cleaned.tracking_number = cleaned.shopee_order_no;
      }
      if (cleaned.shopee_refund_amount !== undefined && cleaned.shopee_refund_amount !== null) {
        await this.refundService.ensureShopeeRefund(
          current.id,
          current.order_id,
          Number(cleaned.shopee_refund_amount),
          cleaned.notes
        );
      }
      if (cleaned.tracking_number && ['PACKED', 'READY'].includes(current.status)) {
        if (!cleaned.status) {
          cleaned.status = 'IN_TRANSIT';
          targetStatus = 'IN_TRANSIT';
        }
      }
    } else {
      // Switched away from Shopee: clear Shopee data and cancel any pending Shopee refund
      cleaned.shopee_refund_amount = null;
      cleaned.shopee_username = null;
      cleaned.shopee_order_no = null;
      cleaned.shopee_variant = null;
      cleaned.shipping_method = 'MANUAL';
      await this.refundService.ensureShopeeRefund(current.id, current.order_id, 0);

      if (cleaned.actual_shipping_cost !== undefined && cleaned.actual_shipping_cost !== null) {
        targetStatus = await processShippingCostVariance({
          prisma: this.prisma,
          refundService: this.refundService,
          invoiceCalcService: this.invoiceCalcService,
          current,
          cleaned,
          targetStatus,
        });
      } else if (cleaned.actual_shipping_cost === null && current.actual_shipping_cost !== null) {
        const prevPositiveDiff = Math.max(0, Number(current.shipping_cost_difference || 0));
        cleaned.shipping_cost_difference = null;
        if (prevPositiveDiff > 0 && current.order && current.order_id) {
          const baseTotalBill = Math.max(0, Number(current.order.total_bill || 0) - prevPositiveDiff);
          const baseCustomerShipping = Math.max(
            0,
            Number(current.order.customer_shipping || 0) - prevPositiveDiff
          );
          const paidAmount = Number(current.order.paid_amount || 0);
          await this.prisma.order.update({
            where: { id: current.order_id },
            data: {
              customer_shipping: baseCustomerShipping,
              total_bill: baseTotalBill,
              outstanding_amount: Math.max(0, baseTotalBill - paidAmount),
            },
          });
          await this.prisma.invoice_order.updateMany({
            where: { order_id: current.order_id },
            data: { snapshot_amount: baseTotalBill },
          });
          await this.invoiceCalcService.refreshPaymentTarget({ order_id: current.order_id });
        }
        if (current.status === 'WAITING_SETTLEMENT' && !cleaned.status) {
          cleaned.status = current.packed_at ? 'PACKED' : 'WAITING_PACKING';
          targetStatus = cleaned.status;
        }
      }
    }

    const data = await this.prisma.shipment.update({ where: { id }, data: cleaned });
    if (cleaned.status) {
      const orderIdsToSync = Array.from(
        new Set([
          data.order_id,
          ...(current.shipment_orders || []).map((so) => so.order_id),
        ])
      ).filter(Boolean);

      for (const ordId of orderIdsToSync) {
        await this.syncItems(ordId, cleaned.status, user_id);
      }
    }
    return data;
  }

  async merge(
    body: {
      shipment_ids: number[];
      address?: string;
      courier?: string;
      service_type?: string;
      notes?: string;
    },
    user_id?: number
  ) {
    const rawIds = body.shipment_ids || [];
    const shipmentIds = rawIds.map((id) => Number(id)).filter((id) => !isNaN(id) && id > 0);

    if (shipmentIds.length < 2) {
      throw new BadRequestException('Pilih minimal 2 pengiriman untuk digabungkan.');
    }

    const shipments = await this.prisma.shipment.findMany({
      where: { id: { in: shipmentIds } },
      include: {
        customer: true,
        order: {
          include: {
            items: { include: { product: true } },
            invoice_links: { include: { invoice: true } },
          },
        },
        shipment_orders: {
          include: {
            order: {
              include: {
                items: { include: { product: true } },
                invoice_links: { include: { invoice: true } },
              },
            },
          },
        },
      },
    });

    if (shipments.length !== shipmentIds.length) {
      throw new BadRequestException('Beberapa data pengiriman yang dipilih tidak ditemukan.');
    }

    // 1. Verify all shipments belong to the exact same customer
    const firstCustomerId = shipments[0].customer_id;
    const isSameCustomer = shipments.every((s) => s.customer_id === firstCustomerId);
    if (!isSameCustomer) {
      throw new BadRequestException(
        'Penggabungan pengiriman hanya dapat dilakukan untuk pelanggan yang sama.'
      );
    }

    // 2. Verify all shipments are not yet shipped / handed to courier
    const hasShippedOrFinal = shipments.some((s) =>
      ['HANDED_TO_COURIER', 'IN_TRANSIT', 'DELIVERED', 'COMPLETED', 'FAILED', 'RETURNED'].includes(
        s.status
      )
    );
    if (hasShippedOrFinal) {
      throw new BadRequestException(
        'Penggabungan pengiriman hanya dapat dilakukan untuk pengiriman yang belum diserahkan ke kurir / belum dikirim.'
      );
    }

    const primary = shipments[0];
    const secondaryShipments = shipments.slice(1);

    // Collect all orders across all shipments
    const ordersMap = new Map<number, any>();
    for (const s of shipments) {
      if (s.order) ordersMap.set(s.order.id, s.order);
      for (const so of s.shipment_orders || []) {
        if (so.order) ordersMap.set(so.order.id, so.order);
      }
    }
    const allOrders = Array.from(ordersMap.values());
    const allOrderIds = Array.from(ordersMap.keys());

    const allOrdersVerifiedPaid =
      allOrders.length > 0 &&
      allOrders.every((ord) => isOrderFullyPaid(ord)) &&
      !shipments.some((s) => s.status === 'WAITING_VERIFICATION');

    const allWereAlreadyPacked =
      allOrdersVerifiedPaid &&
      shipments.every((s) => s.status === 'PACKED' || Boolean(s.packed_at));

    const mergedStatus = !allOrdersVerifiedPaid
      ? 'WAITING_VERIFICATION'
      : allWereAlreadyPacked
        ? 'PACKED'
        : 'WAITING_PACKING';

    // Sum shipping costs
    const totalShippingCost = shipments.reduce(
      (acc, s) => acc + Number(s.shipping_cost || 0),
      0
    );

    // Build consolidated items notes
    const itemsSummary = buildItemsToPackSummary(allOrders, true);

    const orderNumbersList = allOrders
      .map((o) => o.order_number)
      .filter(Boolean)
      .join(', ');

    const finalAddress =
      body.address?.trim() ||
      primary.address ||
      primary.customer?.address ||
      '-';

    const finalCourier = body.courier?.trim() || primary.courier || 'JNE';
    const finalServiceType =
      body.service_type !== undefined ? body.service_type : primary.service_type;

    const mergedNotes =
      body.notes?.trim() ||
      `Penggabungan pesanan: ${orderNumbersList}.\nItem to pack: ${itemsSummary}`;

    return await this.prisma.$transaction(async (tx) => {
      // 1. Link all orders to primary shipment in shipment_orders
      for (const orderId of allOrderIds) {
        await tx.shipment_order.upsert({
          where: {
            shipment_id_order_id: {
              shipment_id: primary.id,
              order_id: orderId,
            },
          },
          create: {
            shipment_id: primary.id,
            order_id: orderId,
          },
          update: {},
        });
      }

      // 2. Delete secondary shipments
      for (const s of secondaryShipments) {
        await tx.shipment_order.deleteMany({
          where: { shipment_id: s.id },
        });
        await tx.shipment.delete({
          where: { id: s.id },
        });
      }

      // 3. Update primary shipment
      const updated = await tx.shipment.update({
        where: { id: primary.id },
        data: {
          status: mergedStatus as any,
          packed_at: allWereAlreadyPacked ? primary.packed_at || new Date() : null,
          address: finalAddress,
          courier: finalCourier,
          service_type: finalServiceType,
          shipping_cost: totalShippingCost,
          notes: mergedNotes,
        },
        include: {
          customer: true,
          shipping_counter: true,
          order: {
            include: {
              items: { include: { product: true } },
              payments: {
                where: { deleted_at: null },
                orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
              },
              invoice_links: {
                include: {
                  invoice: {
                    include: {
                      payments: {
                        where: { deleted_at: null },
                        orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
                      },
                    },
                  },
                },
              },
            },
          },
          shipment_orders: {
            include: {
              order: {
                include: {
                  items: { include: { product: true } },
                  payments: {
                    where: { deleted_at: null },
                    orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
                  },
                  invoice_links: {
                    include: {
                      invoice: {
                        include: {
                          payments: {
                            where: { deleted_at: null },
                            orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });

      return updated;
    });
  }

  async split(
    id: number,
    body: { order_ids?: number[] },
    user_id?: number
  ) {
    const shipment = await this.prisma.shipment.findUniqueOrThrow({
      where: { id },
      include: {
        customer: true,
        order: {
          include: {
            items: { include: { product: true } },
            invoice_links: { include: { invoice: true } },
          },
        },
        shipment_orders: {
          include: {
            order: {
              include: {
                items: { include: { product: true } },
                invoice_links: { include: { invoice: true } },
              },
            },
          },
        },
      },
    });

    if (['DELIVERED', 'COMPLETED'].includes(shipment.status)) {
      throw new BadRequestException(
        'Pemisahan pengiriman tidak dapat dilakukan untuk pengiriman yang sudah selesai (Delivered).'
      );
    }

    const ordersMap = new Map<number, any>();
    if (shipment.order) ordersMap.set(shipment.order.id, shipment.order);
    for (const so of shipment.shipment_orders || []) {
      if (so.order) ordersMap.set(so.order.id, so.order);
    }
    const allOrders = Array.from(ordersMap.values());

    if (allOrders.length <= 1) {
      throw new BadRequestException(
        'Pengiriman ini hanya memiliki 1 pesanan, tidak dapat dipisahkan per pesanan.'
      );
    }

    const hasUnpaidOrder = allOrders.some((ord) => !isOrderFullyPaid(ord));
    if (shipment.status === 'WAITING_VERIFICATION' || hasUnpaidOrder) {
      throw new BadRequestException(
        'Pesanan belum lunas (Full Payment) atau pembayaran belum diverifikasi. ' +
          'Pemisahan pengiriman (Split Shipment) tidak dapat dilakukan sebelum pembayaran lunas dan terverifikasi.'
      );
    }

    const requestedOrderIds = (body.order_ids || []).map(Number).filter((n) => !isNaN(n) && n > 0);
    const splitOrderIds =
      requestedOrderIds.length > 0
        ? requestedOrderIds
        : [allOrders[allOrders.length - 1].id];

    if (splitOrderIds.length >= allOrders.length) {
      throw new BadRequestException(
        'Setidaknya satu pesanan harus tetap berada dalam pengiriman awal.'
      );
    }

    const remainingOrders = allOrders.filter((o) => !splitOrderIds.includes(o.id));
    const ordersToSeparate = allOrders.filter((o) => splitOrderIds.includes(o.id));
    const prevPositiveDiff = Math.max(0, Number(shipment.shipping_cost_difference || 0));
    const getBaseOrderShipping = (ord: any) =>
      ord.id === shipment.order_id
        ? Math.max(0, Number(ord.customer_shipping || 0) - prevPositiveDiff)
        : Number(ord.customer_shipping || 0);
    const isAlreadyPacked =
      Boolean(shipment.packed_at) || shipment.status !== 'WAITING_PACKING';

    const result = await this.prisma.$transaction(async (tx) => {
      // 0. If original shipment had positive shipping variance applied to shipment.order, revert it first
      // so it can be cleanly recalculated against the remaining shipment cost after splitting.
      if (prevPositiveDiff > 0 && shipment.order && shipment.order_id) {
        const baseTotalBill = Math.max(0, Number(shipment.order.total_bill || 0) - prevPositiveDiff);
        const baseCustomerShipping = getBaseOrderShipping(shipment.order);
        const paidAmount = Number(shipment.order.paid_amount || 0);
        await tx.order.update({
          where: { id: shipment.order_id },
          data: {
            customer_shipping: baseCustomerShipping,
            total_bill: baseTotalBill,
            outstanding_amount: Math.max(0, baseTotalBill - paidAmount),
          },
        });
        await tx.invoice_order.updateMany({
          where: { order_id: shipment.order_id },
          data: { snapshot_amount: baseTotalBill },
        });
      }

      // 1. Remove separated orders from original shipment_orders
      await tx.shipment_order.deleteMany({
        where: {
          shipment_id: shipment.id,
          order_id: { in: splitOrderIds },
        },
      });

      // 2. If original shipment.order_id was split off, update primary order_id to one of the remaining
      let newPrimaryOrderId = shipment.order_id;
      if (splitOrderIds.includes(shipment.order_id)) {
        newPrimaryOrderId = remainingOrders[0].id;
      }

      const remainingSummary = buildItemsToPackSummary(remainingOrders, true);

      const remainingCost = remainingOrders.reduce(
        (sum, o) => sum + getBaseOrderShipping(o),
        0
      );

      const updatedOriginal = await tx.shipment.update({
        where: { id: shipment.id },
        data: {
          order_id: newPrimaryOrderId,
          shipping_cost: remainingCost,
          shipping_cost_difference:
            shipment.actual_shipping_cost !== null && shipment.actual_shipping_cost !== undefined
              ? 0
              : shipment.shipping_cost_difference,
          notes: remainingSummary
            ? `Item to pack: ${remainingSummary}`
            : shipment.notes,
        },
        include: {
          customer: true,
          shipping_counter: true,
          order: {
            include: {
              items: { include: { product: true } },
              payments: {
                where: { deleted_at: null },
                orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
              },
              invoice_links: {
                include: {
                  invoice: {
                    include: {
                      payments: {
                        where: { deleted_at: null },
                        orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
                      },
                    },
                  },
                },
              },
            },
          },
          shipment_orders: {
            include: {
              order: {
                include: {
                  items: { include: { product: true } },
                  payments: {
                    where: { deleted_at: null },
                    orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
                  },
                  invoice_links: {
                    include: {
                      invoice: {
                        include: {
                          payments: {
                            where: { deleted_at: null },
                            orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });

      for (const remOrd of remainingOrders) {
        await tx.shipment_order.upsert({
          where: {
            shipment_id_order_id: {
              shipment_id: shipment.id,
              order_id: remOrd.id,
            },
          },
          create: {
            shipment_id: shipment.id,
            order_id: remOrd.id,
          },
          update: {},
        });
      }

      // 3. Create new shipment(s) for the separated orders
      const createdShipments = [];
      for (const sepOrd of ordersToSeparate) {
        const sepSummary = buildItemsToPackSummary([sepOrd], true);

        const newShip = await tx.shipment.create({
          data: {
            order_id: sepOrd.id,
            customer_id: shipment.customer_id,
            address: sepOrd.customer?.address?.trim() || shipment.address,
            courier: shipment.courier || 'JNE',
            service_type: shipment.service_type,
            shipping_counter_id: shipment.shipping_counter_id,
            shipping_method: shipment.shipping_method || 'MANUAL',
            shopee_username: shipment.shopee_username,
            tracking_number: null,
            shipping_cost: getBaseOrderShipping(sepOrd),
            status: isAlreadyPacked ? 'PACKED' : 'WAITING_PACKING',
            packed_at: isAlreadyPacked ? shipment.packed_at || new Date() : null,
            proof_before_url: isAlreadyPacked ? shipment.proof_before_url : null,
            proof_url: isAlreadyPacked ? shipment.proof_url : null,
            notes: sepSummary
              ? `Item to pack: ${sepSummary}`
              : `Pengiriman dipisahkan untuk pesanan ${sepOrd.order_number}.`,
          },
          include: {
            customer: true,
            shipping_counter: true,
            order: {
              include: {
                items: { include: { product: true } },
                invoice_links: { include: { invoice: true } },
              },
            },
            shipment_orders: {
              include: {
                order: {
                  include: {
                    items: { include: { product: true } },
                    invoice_links: { include: { invoice: true } },
                  },
                },
              },
            },
          },
        });

        await tx.shipment_order.create({
          data: {
            shipment_id: newShip.id,
            order_id: sepOrd.id,
          },
        });

        createdShipments.push(newShip);
      }

      return {
        original_shipment: updatedOriginal,
        created_shipments: createdShipments,
      };
    });

    // 4. If original shipment already had actual_shipping_cost, recalculate its variance against remainingCost
    if (
      shipment.actual_shipping_cost !== null &&
      shipment.actual_shipping_cost !== undefined &&
      shipment.shipping_method !== 'SHOPEE'
    ) {
      const cleanedVariance: any = {
        actual_shipping_cost: Number(shipment.actual_shipping_cost),
      };
      await processShippingCostVariance({
        prisma: this.prisma,
        refundService: this.refundService,
        invoiceCalcService: this.invoiceCalcService,
        current: result.original_shipment,
        cleaned: cleanedVariance,
        targetStatus: result.original_shipment.status,
      });
      result.original_shipment = await this.prisma.shipment.update({
        where: { id: shipment.id },
        data: {
          shipping_cost_difference: cleanedVariance.shipping_cost_difference,
          ...(cleanedVariance.status ? { status: cleanedVariance.status } : {}),
        },
        include: {
          customer: true,
          shipping_counter: true,
          order: {
            include: {
              items: { include: { product: true } },
              payments: {
                where: { deleted_at: null },
                orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
              },
              invoice_links: {
                include: {
                  invoice: {
                    include: {
                      payments: {
                        where: { deleted_at: null },
                        orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
                      },
                    },
                  },
                },
              },
            },
          },
          shipment_orders: {
            include: {
              order: {
                include: {
                  items: { include: { product: true } },
                  payments: {
                    where: { deleted_at: null },
                    orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
                  },
                  invoice_links: {
                    include: {
                      invoice: {
                        include: {
                          payments: {
                            where: { deleted_at: null },
                            orderBy: [{ payment_date: 'desc' }, { id: 'desc' }],
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });
    } else if (result.original_shipment.order_id) {
      await this.invoiceCalcService.refreshPaymentTarget({
        order_id: result.original_shipment.order_id,
      });
    }

    for (const sepOrd of ordersToSeparate) {
      await this.invoiceCalcService.refreshPaymentTarget({ order_id: sepOrd.id });
    }

    return result;
  }

  async verifyPayment(
    id: number,
    body?: { payment_id?: number; action?: 'VERIFY' | 'REJECT' },
    user_id?: number
  ) {
    const shipment = await this.findOne(id);
    const ordersMap = new Map<number, any>();
    if (shipment.order) ordersMap.set(shipment.order.id, shipment.order);
    for (const so of shipment.shipment_orders || []) {
      if (so.order) ordersMap.set(so.order.id, so.order);
    }
    const allOrders = Array.from(ordersMap.values());
    const orderIds = allOrders.map((o) => o.id);

    const invoiceIdsSet = new Set<number>();
    for (const ord of allOrders) {
      for (const link of ord.invoice_links || []) {
        if (link.invoice_id) invoiceIdsSet.add(link.invoice_id);
        else if (link.invoice?.id) invoiceIdsSet.add(link.invoice.id);
      }
    }
    const invoiceIds = Array.from(invoiceIdsSet);

    const action = body?.action === 'REJECT' ? 'REJECT' : 'VERIFY';
    const specificPaymentId = body?.payment_id ? Number(body.payment_id) : null;

    const pendingWhere: any = specificPaymentId
      ? { id: specificPaymentId, deleted_at: null, status: 'PENDING' }
      : {
          deleted_at: null,
          status: 'PENDING',
          OR: [
            ...(invoiceIds.length > 0 ? [{ invoice_id: { in: invoiceIds } }] : []),
            ...(orderIds.length > 0 ? [{ order_id: { in: orderIds } }] : []),
          ],
        };

    const pendingPayments =
      invoiceIds.length > 0 || orderIds.length > 0 || specificPaymentId
        ? await this.prisma.payment.findMany({ where: pendingWhere })
        : [];

    if (action === 'REJECT') {
      if (pendingPayments.length === 0) {
        throw new BadRequestException('Tidak ada bukti pembayaran berstatus PENDING untuk ditolak.');
      }
      await this.prisma.payment.updateMany({
        where: { id: { in: pendingPayments.map((p) => p.id) } },
        data: { status: 'REJECTED', verified_by_id: null },
      });
      for (const invId of invoiceIds) {
        await this.invoiceCalcService.refreshInvoicePayment(invId);
      }
      for (const ordId of orderIds) {
        if (invoiceIds.length === 0) {
          await this.invoiceCalcService.refreshOrderPayment(ordId);
        }
      }
      return this.findOne(id);
    }

    if (pendingPayments.length > 0) {
      await this.prisma.payment.updateMany({
        where: { id: { in: pendingPayments.map((p) => p.id) } },
        data: { status: 'VERIFIED', verified_by_id: user_id || null },
      });
    }

    for (const invId of invoiceIds) {
      await this.invoiceCalcService.refreshInvoicePayment(invId);
    }
    for (const ordId of orderIds) {
      const hasInv = allOrders
        .find((o) => o.id === ordId)
        ?.invoice_links?.some((l: any) => l.invoice_id || l.invoice?.id);
      if (!hasInv) {
        await this.invoiceCalcService.refreshOrderPayment(ordId);
      }
    }

    const refreshed = await this.findOne(id);
    const refreshedOrdersMap = new Map<number, any>();
    if (refreshed.order) refreshedOrdersMap.set(refreshed.order.id, refreshed.order);
    for (const so of refreshed.shipment_orders || []) {
      if (so.order) refreshedOrdersMap.set(so.order.id, so.order);
    }
    const refreshedOrders = Array.from(refreshedOrdersMap.values());
    const allVerifiedFullPaid =
      refreshedOrders.length > 0 && refreshedOrders.every((ord) => isOrderFullyPaid(ord));

    if (!allVerifiedFullPaid) {
      throw new BadRequestException(
        'Tagihan invoice/pesanan ini masih belum lunas penuh (Not Full Payment). ' +
          'Pengiriman belum dapat dilanjutkan ke tahap Packing sebelum seluruh pembayaran lunas dan diverifikasi.'
      );
    }

    if (refreshed.status === 'WAITING_VERIFICATION') {
      await this.prisma.shipment.update({
        where: { id },
        data: { status: 'WAITING_PACKING' as any },
      });
    }

    return this.findOne(id);
  }

  async ensureShipmentForOrder(order_id: number) {
    return ensureShipmentForOrderHelper(this.prisma, order_id);
  }

  async findEligibleOrdersForShipment(search?: string) {
    const q = String(search || '').trim();
    const orders = await this.prisma.order.findMany({
      where: {
        deleted_at: null,
        status: { notIn: ['CANCELLED', 'SHIPPED', 'COMPLETED', 'UNAVAILABLE', 'REFUND'] as any },
        shipments: { none: {} },
        shipment_orders: { none: {} },
        ...(q
          ? {
              OR: [
                { order_number: { contains: q, mode: 'insensitive' } },
                { customer: { full_name: { contains: q, mode: 'insensitive' } } },
                { period: { name: { contains: q, mode: 'insensitive' } } },
              ],
            }
          : {}),
      },
      orderBy: [{ order_date: 'desc' }, { id: 'desc' }],
      include: {
        customer: { include: { whatsapp_group: true } },
        period: true,
        items: { include: { product: true } },
        invoice_links: { include: { invoice: true } },
      },
      take: 200,
    });

    return orders
      .filter((ord) => {
        const items = ord.items || [];
        if (items.length === 0) return false;
        const activeItems = items.filter((it) => it.fulfillment_status !== 'UNAVAILABLE');
        if (activeItems.length === 0) return false;
        const isReadyStockOrder = ord.period?.code === 'READY-STOCK';
        const hasPurchasedItem = activeItems.some(
          (it) =>
            it.purchase_status === 'PURCHASED' ||
            ['AVAILABLE', 'READY_TO_SHIP', 'SHIPPED', 'DELIVERED'].includes(
              String(it.fulfillment_status || '')
            ) ||
            it.source_type === 'READY_STOCK' ||
            isReadyStockOrder
        );
        return hasPurchasedItem;
      })
      .map((ord) => ({
        ...ord,
        is_fully_paid: isOrderFullyPaid(ord),
      }));
  }

  async generateFromOrders(rawOrderIds: number[], user_id?: number) {
    const orderIds = Array.from(
      new Set((rawOrderIds || []).map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0))
    );
    if (orderIds.length === 0) {
      throw new BadRequestException('Pilih minimal 1 order untuk membuat shipment.');
    }

    const orders = await this.prisma.order.findMany({
      where: {
        id: { in: orderIds },
        deleted_at: null,
        status: { notIn: ['CANCELLED'] as any },
      },
      include: {
        customer: true,
        items: true,
        shipments: true,
        shipment_orders: true,
        invoice_links: { include: { invoice: true } },
      },
    });

    if (orders.length === 0) {
      throw new BadRequestException('Order yang dipilih tidak ditemukan.');
    }

    const alreadyLinked = orders.filter(
      (o) => (o.shipments && o.shipments.length > 0) || (o.shipment_orders && o.shipment_orders.length > 0)
    );
    if (alreadyLinked.length > 0) {
      throw new BadRequestException(
        `Order ${alreadyLinked.map((o) => o.order_number).join(', ')} sudah memiliki shipment aktif.`
      );
    }

    // Enforce all selected orders belong to the same customer and bundle into 1 shipment
    const distinctCustomerIds = Array.from(new Set(orders.map((ord) => ord.customer_id)));
    if (distinctCustomerIds.length > 1) {
      throw new BadRequestException(
        'Seluruh order yang dipilih harus berasal dari customer yang sama untuk digabung menjadi 1 shipment.'
      );
    }

    const byCustomer = new Map<number, typeof orders>();
    byCustomer.set(distinctCustomerIds[0], orders);

    const createdShipments: any[] = [];

    await this.prisma.$transaction(async (tx) => {
      for (const [customerId, groupOrders] of byCustomer.entries()) {
        const primary = groupOrders[0];
        const allPaid = groupOrders.every((ord) => isOrderFullyPaid(ord));
        const initialStatus = allPaid ? 'WAITING_PACKING' : 'WAITING_VERIFICATION';
        const totalShipping = groupOrders.reduce(
          (sum, ord) => sum + Number(ord.customer_shipping || ord.local_shipping || 0),
          0
        );

        const created = await tx.shipment.create({
          data: {
            order_id: primary.id,
            customer_id: customerId,
            address: primary.customer?.address || '-',
            courier: primary.shipping_courier || 'JNE',
            service_type: primary.shipping_service || null,
            shipping_cost: totalShipping,
            shipping_method: primary.shipping_method || 'MANUAL',
            status: initialStatus as any,
          },
        });

        for (const ord of groupOrders) {
          await tx.shipment_order.upsert({
            where: {
              shipment_id_order_id: {
                shipment_id: created.id,
                order_id: ord.id,
              },
            },
            create: {
              shipment_id: created.id,
              order_id: ord.id,
            },
            update: {},
          });
        }

        createdShipments.push(created);
      }
    });

    return {
      count: createdShipments.length,
      shipments: createdShipments,
    };
  }

  async remove(id: number, user_id?: number) {
    const current = await this.prisma.shipment.findUnique({
      where: { id },
      include: {
        shipment_orders: true,
      },
    });
    if (!current) {
      throw new BadRequestException('Shipment tidak ditemukan.');
    }

    const deletableStatuses = ['WAITING_VERIFICATION', 'WAITING_PACKING', 'PACKED', 'READY'];
    if (!deletableStatuses.includes(current.status)) {
      throw new BadRequestException(
        'Pengiriman tidak dapat dihapus karena sudah melewati tahap Packed (sedang dikirim atau sudah selesai).'
      );
    }

    const orderIdsSet = new Set<number>();
    if (current.order_id) orderIdsSet.add(current.order_id);
    for (const so of current.shipment_orders || []) {
      orderIdsSet.add(so.order_id);
    }
    const orderIds = Array.from(orderIdsSet);

    await this.prisma.$transaction(async (tx) => {
      await tx.shipment_order.deleteMany({
        where: { shipment_id: id },
      });
      await tx.shipment.delete({
        where: { id },
      });

      if (orderIds.length > 0) {
        await tx.order_item.updateMany({
          where: {
            order_id: { in: orderIds },
            fulfillment_status: 'READY_TO_SHIP' as any,
          },
          data: {
            fulfillment_status: 'AVAILABLE' as any,
            status_updated_at: new Date(),
          },
        });
        await tx.order.updateMany({
          where: {
            id: { in: orderIds },
            status: 'READY_TO_SHIP' as any,
          },
          data: {
            status: 'PURCHASED' as any,
          },
        });
      }
    });

    // Permanently delete packing & proof images from S3/MinIO storage
    await this.uploadsService.deleteFilesByUrl([
      current.proof_before_url,
      current.proof_url,
    ]);

    return {
      deleted: true,
      id,
      revertedOrderIds: orderIds,
      deletedBy: user_id || null,
    };
  }
}
