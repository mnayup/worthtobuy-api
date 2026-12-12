import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../config/prisma/prisma.service';
import { sequence } from '../../common/utils/http.utils';

@Injectable()
export class RefundService {
  constructor(private prisma: PrismaService) { }

  async ensureOverpaymentRefund(invoice_id: number, amount: number) {
    const source_key = `INVOICE-${invoice_id}-OVERPAYMENT`;
    const existing = await this.prisma.refund.findUnique({ where: { source_key } });
    if (existing?.status === 'REJECTED') {
      return existing;
    }
    if (amount <= 0) {
      if (!existing || existing.status === 'PAID') return existing;
      if (existing.status === 'REQUESTED') return this.prisma.refund.delete({ where: { id: existing.id } });
      return this.prisma.refund.update({
        where: { id: existing.id },
        data: { status: 'REJECTED', notes: 'Dibatalkan otomatis karena tidak ada lagi kelebihan pembayaran.' },
      });
    }

    const invWithUnavail = await this.prisma.invoice.findUnique({
      where: { id: invoice_id },
      select: {
        orders: {
          select: {
            order: {
              select: {
                items: {
                  where: { fulfillment_status: 'UNAVAILABLE' },
                  select: {
                    manual_product_name: true,
                    product: { select: { name: true } },
                  },
                },
              },
            },
          },
        },
      },
    });
    const unavailNames = (invWithUnavail?.orders || [])
      .flatMap((l) => l.order?.items || [])
      .map((it) => it.product?.name || it.manual_product_name)
      .filter(Boolean) as string[];
    const reason =
      unavailNames.length > 0
        ? `Kelebihan pembayaran akibat barang tidak tersedia (${[...new Set(unavailNames)].join(', ')}).`
        : 'Kelebihan pembayaran terdeteksi otomatis.';

    if (existing?.status === 'PAID') {
      await this.prisma.refund.update({ where: { id: existing.id }, data: { source_key: null } });
    } else if (existing) {
      return this.prisma.refund.update({
        where: { id: existing.id },
        data: {
          amount,
          reason,
          invoice_id,
        },
      });
    }
    return this.prisma.refund.upsert({
      where: { source_key },
      update: {
        amount,
        reason,
        invoice_id,
        source: 'OVERPAYMENT',
      },
      create: {
        refund_number: sequence('REF-AUTO'),
        invoice_id,
        amount,
        reason,
        source: 'OVERPAYMENT',
        source_key,
        auto_generated: true,
        status: 'REQUESTED',
      },
    });
  }

  async removeUnavailableItemRefund(order_item_id: number) {
    const source_key = `ITEM-${order_item_id}-UNAVAILABLE`;
    const existing = await this.prisma.refund.findUnique({ where: { source_key } });
    if (!existing) return null;
    if (existing.status === 'PAID' || existing.status === 'REJECTED') return existing;
    if (existing.status === 'REQUESTED') {
      await this.prisma.refund.delete({ where: { id: existing.id } });
      return null;
    }
    return this.prisma.refund.update({
      where: { id: existing.id },
      data: { status: 'REJECTED', notes: 'Dibatalkan otomatis karena barang kembali tersedia.' },
    });
  }

  async ensureUnavailableItemRefund(order_item_id: number) {
    const item = await this.prisma.order_item.findUniqueOrThrow({
      where: { id: order_item_id },
      include: {
        order: {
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
            refunds: { where: { deleted_at: null } },
          },
        },
        product: true,
      },
    });
    const source_key = `ITEM-${order_item_id}-UNAVAILABLE`;
    const existing = await this.prisma.refund.findUnique({ where: { source_key } });

    // Check invoice_order first: only create refund if customer has already paid DP on the invoice/order
    const activeInvoiceLink = (item.order.invoice_links || []).find(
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
    const verifiedOrderPayments = (item.order.payments || []).reduce(
      (sum, p) => sum + Number(p.amount || 0),
      0
    );
    const orderPaid = Number(item.order.paid_amount || 0);

    const hasCustomerPaidDp =
      Boolean(linkedInvoice) &&
      (invoicePaid > 0 || verifiedInvoicePayments > 0 || verifiedOrderPayments > 0) &&
      orderPaid > 0 &&
      !['NEW', 'WAITING_DP'].includes(item.order.status);

    const itemAmount = Number(item.unit_price_foreign) * item.quantity;
    const otherActiveRefunds = item.order.refunds
      .filter(
        (refund) =>
          refund.source === 'UNAVAILABLE_ITEM' &&
          refund.source_key !== source_key &&
          refund.status !== 'REJECTED'
      )
      .reduce((sum, refund) => sum + Number(refund.amount), 0);
    const paidAvailable = hasCustomerPaidDp
      ? Math.max(0, orderPaid - otherActiveRefunds)
      : 0;
    const amount = hasCustomerPaidDp ? Math.min(itemAmount, paidAvailable) : 0;

    if (!hasCustomerPaidDp || amount <= 0) {
      if (!existing || existing.status === 'PAID' || existing.status === 'REJECTED') {
        return null;
      }
      if (existing.status === 'REQUESTED') {
        await this.prisma.refund.delete({ where: { id: existing.id } });
        return null;
      }
      return this.prisma.refund.update({
        where: { id: existing.id },
        data: {
          status: 'REJECTED',
          notes: 'Dibatalkan otomatis karena belum ada pembayaran DP yang perlu dikembalikan.',
        },
      });
    }
    if (existing?.status === 'PAID') return existing;
    const invoice_id = linkedInvoice?.id ?? item.order.invoice_links[0]?.invoice_id;
    const customer_id = item.order.customer_id || linkedInvoice?.customer_id || null;
    const label = item.product?.name || item.manual_product_name || `Item #${item.id}`;
    if (existing) {
      return this.prisma.refund.update({
        where: { id: existing.id },
        data: {
          amount,
          order_id: item.order_id,
          invoice_id,
          customer_id,
          reason: `Barang tidak dapat: ${label}.`,
        },
      });
    }
    const refund = await this.prisma.refund.upsert({
      where: { source_key },
      update: {
        amount,
        order_id: item.order_id,
        invoice_id,
        customer_id,
        reason: `Barang tidak dapat: ${label}.`,
        source: 'UNAVAILABLE_ITEM',
      },
      create: {
        refund_number: sequence('REF-AUTO'),
        order_id: item.order_id,
        invoice_id,
        customer_id,
        amount,
        reason: `Barang tidak dapat: ${label}.`,
        source: 'UNAVAILABLE_ITEM',
        source_key,
        auto_generated: true,
        status: 'REQUESTED',
      },
    });
    if (invoice_id) {
      await this.prisma.invoice.update({ where: { id: invoice_id }, data: { status: 'REFUND_DUE' } });
    }
    return refund;
  }

  async ensureShippingRefund(shipment_id: number, order_id: number, amount: number) {
    const source_key = `SHIPMENT-${shipment_id}-OVERPAYMENT`;
    const existing = await this.prisma.refund.findUnique({ where: { source_key } });
    if (amount <= 0) {
      if (!existing || existing.status === 'PAID' || existing.status === 'REJECTED') {
        return existing;
      }
      if (existing.status === 'REQUESTED') {
        return this.prisma.refund.delete({ where: { id: existing.id } });
      }
      return this.prisma.refund.update({
        where: { id: existing.id },
        data: {
          status: 'REJECTED',
          notes: 'Dibatalkan otomatis karena tidak ada kelebihan ongkir.',
        },
      });
    }
    const order = await this.prisma.order.findUnique({
      where: { id: order_id },
      include: { invoice_links: true },
    });
    const invoice_id = order?.invoice_links?.[0]?.invoice_id || null;

    if (existing?.status === 'PAID') {
      await this.prisma.refund.update({ where: { id: existing.id }, data: { source_key: null } });
    } else if (existing) {
      return this.prisma.refund.update({
        where: { id: existing.id },
        data: {
          amount,
          reason: 'Kelebihan ongkir pengiriman terdeteksi otomatis.',
          order_id,
          invoice_id,
          customer_id: order?.customer_id || null,
        },
      });
    }

    const refund = await this.prisma.refund.upsert({
      where: { source_key },
      update: {
        amount,
        reason: 'Kelebihan ongkir pengiriman terdeteksi otomatis.',
        order_id,
        invoice_id,
        customer_id: order?.customer_id || null,
        source: 'SHIPPING_OVERPAYMENT',
      },
      create: {
        refund_number: sequence('REF-ONGKIR'),
        order_id,
        invoice_id,
        customer_id: order?.customer_id || null,
        amount,
        reason: 'Kelebihan ongkir pengiriman terdeteksi otomatis.',
        source: 'SHIPPING_OVERPAYMENT',
        source_key,
        auto_generated: true,
        status: 'REQUESTED',
      },
    });

    if (invoice_id) {
      await this.prisma.invoice.update({
        where: { id: invoice_id },
        data: { status: 'REFUND_DUE' },
      });
    }
    return refund;
  }

  async ensureShopeeRefund(
    shipment_id: number,
    order_id: number,
    amount: number,
    customReason?: string
  ) {
    const source_key = `SHIPMENT-${shipment_id}-SHOPEE-REFUND`;
    const existing = await this.prisma.refund.findUnique({ where: { source_key } });
    if (amount <= 0) {
      if (!existing || existing.status === 'PAID' || existing.status === 'REJECTED') {
        return existing;
      }
      if (existing.status === 'REQUESTED') {
        return this.prisma.refund.delete({ where: { id: existing.id } });
      }
      return this.prisma.refund.update({
        where: { id: existing.id },
        data: {
          status: 'REJECTED',
          notes: 'Dibatalkan otomatis karena nominal refund Shopee 0.',
        },
      });
    }

    const order = await this.prisma.order.findUnique({
      where: { id: order_id },
      include: { invoice_links: true },
    });
    const invoice_id = order?.invoice_links?.[0]?.invoice_id || null;
    const reason =
      customReason ||
      `Refund Checkout Shopee - Pengembalian dana pesanan ${order?.order_number || ''}`.trim();

    if (existing?.status === 'PAID') {
      await this.prisma.refund.update({ where: { id: existing.id }, data: { source_key: null } });
    } else if (existing) {
      return this.prisma.refund.update({
        where: { id: existing.id },
        data: {
          amount,
          reason,
          order_id,
          invoice_id,
          customer_id: order?.customer_id || null,
        },
      });
    }

    const refund = await this.prisma.refund.upsert({
      where: { source_key },
      update: {
        amount,
        reason,
        order_id,
        invoice_id,
        customer_id: order?.customer_id || null,
        source: 'SHOPEE_CHECKOUT',
      },
      create: {
        refund_number: sequence('REF-SHOPEE'),
        order_id,
        invoice_id,
        customer_id: order?.customer_id || null,
        amount,
        reason,
        source: 'SHOPEE_CHECKOUT',
        source_key,
        auto_generated: true,
        status: 'REQUESTED',
      },
    });

    if (invoice_id) {
      await this.prisma.invoice.update({
        where: { id: invoice_id },
        data: { status: 'REFUND_DUE' },
      });
    }
    return refund;
  }
}

