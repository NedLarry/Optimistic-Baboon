import type { PageRequest } from '../../application/paging.js';
import type { PaymentFilter, PaymentRepository, RefundRepository, SettlementGroup } from '../../application/ports.js';
import type { Mode } from '../../domain/common.js';
import { Payment } from '../../domain/payments.js';
import { Refund } from '../../domain/refunds.js';
import type { Payment as PaymentRow, Prisma, Refund as RefundRow } from '../../generated/prisma/client.js';
import { type Database, fromJson, toJson, toNumber, toNumberOrNull } from '../database.js';

const toPayment = (r: PaymentRow): Payment =>
  Payment.restore({
    ...r,
    amount: toNumber(r.amount),
    fee: toNumberOrNull(r.fee),
    amountRefunded: toNumber(r.amountRefunded),
    metadata: fromJson(r.metadata),
  });

const paymentData = (p: Payment) => ({
  merchantId: p.merchantId,
  mode: p.mode,
  idempotencyKey: p.idempotencyKey,
  requestHash: p.requestHash,
  amount: BigInt(p.amount),
  currency: p.currency,
  reference: p.reference,
  description: p.description,
  customerEmail: p.customerEmail,
  callbackUrl: p.callbackUrl,
  metadata: toJson(p.metadata),
  status: p.status,
  checkoutToken: p.checkoutToken,
  channel: p.channel,
  cardBrand: p.cardBrand,
  cardLast4: p.cardLast4,
  processorReference: p.processorReference,
  expiresAt: p.expiresAt,
  paidAt: p.paidAt,
  fee: p.fee === null ? null : BigInt(p.fee),
  amountRefunded: BigInt(p.amountRefunded),
  settlementId: p.settlementId,
  failureCode: p.failureCode,
  failureMessage: p.failureMessage,
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});

export class PrismaPaymentRepository implements PaymentRepository {
  constructor(private readonly db: Database) {}

  async getById(merchantId: string, mode: Mode, id: string) {
    const row = await this.db.client.payment.findFirst({ where: { id, merchantId, mode } });
    return row ? toPayment(row) : null;
  }

  async getByCheckoutToken(checkoutToken: string) {
    const row = await this.db.client.payment.findUnique({ where: { checkoutToken } });
    return row ? toPayment(row) : null;
  }

  async getByReference(merchantId: string, mode: Mode, reference: string) {
    const row = await this.db.client.payment.findUnique({ where: { merchantId_mode_reference: { merchantId, mode, reference } } });
    return row ? toPayment(row) : null;
  }

  async getByIdempotencyKey(merchantId: string, mode: Mode, idempotencyKey: string) {
    const row = await this.db.client.payment.findUnique({
      where: { merchantId_mode_idempotencyKey: { merchantId, mode, idempotencyKey } },
    });
    return row ? toPayment(row) : null;
  }

  async list(merchantId: string, mode: Mode, filter: PaymentFilter, page: PageRequest) {
    const where: Prisma.PaymentWhereInput = {
      merchantId,
      mode,
      ...(filter.status && { status: filter.status }),
      ...((filter.createdFrom || filter.createdTo) && {
        createdAt: { ...(filter.createdFrom && { gte: filter.createdFrom }), ...(filter.createdTo && { lt: filter.createdTo }) },
      }),
    };
    const [rows, total] = await Promise.all([
      this.db.client.payment.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: page.skip, take: page.take }),
      this.db.client.payment.count({ where }),
    ]);
    return { items: rows.map(toPayment), total };
  }

  // Lock, then read: the second statement sees the row as committed by whoever held the lock
  // before us (READ COMMITTED takes a fresh snapshot per statement).
  async lockById(id: string) {
    const locked = await this.db.client.$queryRaw<{ id: string }[]>`SELECT id FROM payments WHERE id = ${id}::uuid FOR UPDATE`;
    if (locked.length === 0) return null;
    return toPayment(await this.db.client.payment.findUniqueOrThrow({ where: { id } }));
  }

  async lockByCheckoutToken(checkoutToken: string) {
    const locked = await this.db.client.$queryRaw<{ id: string }[]>`
      SELECT id FROM payments WHERE checkout_token = ${checkoutToken} FOR UPDATE`;
    if (locked.length === 0) return null;
    return toPayment(await this.db.client.payment.findUniqueOrThrow({ where: { id: locked[0]!.id } }));
  }

  async add(payment: Payment) {
    await this.db.run((c) => c.payment.create({ data: { id: payment.id, ...paymentData(payment) } }));
  }

  async update(payment: Payment) {
    await this.db.run((c) => c.payment.update({ where: { id: payment.id }, data: paymentData(payment) }));
  }

  async listProcessing(updatedBefore: Date, take: number) {
    const rows = await this.db.client.payment.findMany({
      where: { status: 'Processing', updatedAt: { lte: updatedBefore } },
      orderBy: { updatedAt: 'asc' },
      take,
    });
    return rows.map(toPayment);
  }

  async findSettlementGroups(paidBefore: Date, take: number): Promise<SettlementGroup[]> {
    const groups = await this.db.client.payment.groupBy({
      by: ['merchantId', 'mode', 'currency'],
      where: { status: 'Succeeded', settlementId: null, paidAt: { lte: paidBefore } },
      orderBy: [{ merchantId: 'asc' }, { mode: 'asc' }, { currency: 'asc' }],
      take,
    });
    return groups.map((g) => ({ merchantId: g.merchantId, mode: g.mode, currency: g.currency }));
  }

  async claimSettleable(group: SettlementGroup, paidBefore: Date, take: number) {
    const locked = await this.db.client.$queryRaw<{ id: string }[]>`
      SELECT id FROM payments
      WHERE merchant_id = ${group.merchantId}::uuid AND mode = ${group.mode}::"mode" AND currency = ${group.currency}
        AND status = 'Succeeded' AND settlement_id IS NULL AND paid_at <= ${paidBefore}::timestamptz
      ORDER BY paid_at
      LIMIT ${take}
      FOR UPDATE SKIP LOCKED`;
    if (locked.length === 0) return [];
    const rows = await this.db.client.payment.findMany({ where: { id: { in: locked.map((l) => l.id) } }, orderBy: { paidAt: 'asc' } });
    return rows.map(toPayment);
  }

  async expireDue(now: Date, batchSize: number): Promise<number> {
    // Status is re-checked in the UPDATE itself, so a payment that left Pending between the
    // subquery and the write is not touched.
    return this.db.client.$executeRaw`
      UPDATE payments SET status = 'Expired', updated_at = ${now}::timestamptz
      WHERE status = 'Pending' AND id IN (
        SELECT id FROM payments WHERE status = 'Pending' AND expires_at <= ${now}::timestamptz
        ORDER BY expires_at LIMIT ${batchSize})`;
  }
}

const toRefund = (r: RefundRow): Refund =>
  Refund.restore({
    ...r,
    amount: toNumber(r.amount),
    fromPending: toNumber(r.fromPending),
    fromAvailable: toNumber(r.fromAvailable),
  });

const refundData = (r: Refund) => ({
  merchantId: r.merchantId,
  mode: r.mode,
  paymentId: r.paymentId,
  amount: BigInt(r.amount),
  currency: r.currency,
  reason: r.reason,
  status: r.status,
  idempotencyKey: r.idempotencyKey,
  requestHash: r.requestHash,
  fromPending: BigInt(r.fromPending),
  fromAvailable: BigInt(r.fromAvailable),
  processorReference: r.processorReference,
  failureReason: r.failureReason,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
  completedAt: r.completedAt,
});

export class PrismaRefundRepository implements RefundRepository {
  constructor(private readonly db: Database) {}

  async add(refund: Refund) {
    await this.db.run((c) => c.refund.create({ data: { id: refund.id, ...refundData(refund) } }));
  }

  async update(refund: Refund) {
    await this.db.run((c) => c.refund.update({ where: { id: refund.id }, data: refundData(refund) }));
  }

  async getById(merchantId: string, mode: Mode, id: string) {
    const row = await this.db.client.refund.findFirst({ where: { id, merchantId, mode } });
    return row ? toRefund(row) : null;
  }

  async find(id: string) {
    const row = await this.db.client.refund.findUnique({ where: { id } });
    return row ? toRefund(row) : null;
  }

  async getByIdempotencyKey(merchantId: string, mode: Mode, idempotencyKey: string) {
    const row = await this.db.client.refund.findUnique({ where: { merchantId_mode_idempotencyKey: { merchantId, mode, idempotencyKey } } });
    return row ? toRefund(row) : null;
  }

  async lockById(id: string) {
    const locked = await this.db.client.$queryRaw<{ id: string }[]>`SELECT id FROM refunds WHERE id = ${id}::uuid FOR UPDATE`;
    if (locked.length === 0) return null;
    return toRefund(await this.db.client.refund.findUniqueOrThrow({ where: { id } }));
  }

  async list(merchantId: string, mode: Mode, paymentId: string | undefined, page: PageRequest) {
    const where = { merchantId, mode, ...(paymentId && { paymentId }) };
    const [rows, total] = await Promise.all([
      this.db.client.refund.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: page.skip, take: page.take }),
      this.db.client.refund.count({ where }),
    ]);
    return { items: rows.map(toRefund), total };
  }

  async listPending(createdBefore: Date, take: number) {
    const rows = await this.db.client.refund.findMany({
      where: { status: 'Pending', createdAt: { lte: createdBefore } },
      orderBy: { createdAt: 'asc' },
      take,
    });
    return rows.map(toRefund);
  }
}
