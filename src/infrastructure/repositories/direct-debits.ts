import type { PageRequest } from '../../application/paging.js';
import type { DirectDebitFilter, DirectDebitRepository, SettlementGroup } from '../../application/ports.js';
import type { Mode } from '../../domain/common.js';
import { DirectDebit, Mandate, type MandateCanceller, type MandateStatus } from '../../domain/direct-debits.js';
import type { DirectDebit as DebitRow, Mandate as MandateRow, Prisma } from '../../generated/prisma/client.js';
import { type Database, fromJson, toJson, toNumber, toNumberOrNull } from '../database.js';

const toMandate = (r: MandateRow): Mandate =>
  Mandate.restore({
    ...r,
    maxAmount: toNumber(r.maxAmount),
    metadata: fromJson(r.metadata),
    cancelledBy: r.cancelledBy as MandateCanceller | null,
  });

const mandateData = (m: Mandate) => ({
  merchantId: m.merchantId,
  mode: m.mode,
  code: m.code,
  reference: m.reference,
  idempotencyKey: m.idempotencyKey,
  requestHash: m.requestHash,
  customerEmail: m.customerEmail,
  accountName: m.accountName,
  bankCode: m.bankCode,
  bankName: m.bankName,
  accountNumber: m.accountNumber,
  currency: m.currency,
  maxAmount: BigInt(m.maxAmount),
  startsAt: m.startsAt,
  endsAt: m.endsAt,
  description: m.description,
  metadata: toJson(m.metadata),
  status: m.status,
  statusReason: m.statusReason,
  authorizationExpiresAt: m.authorizationExpiresAt,
  authorizedAt: m.authorizedAt,
  cancelledAt: m.cancelledAt,
  cancelledBy: m.cancelledBy,
  createdAt: m.createdAt,
  updatedAt: m.updatedAt,
});

const toDebit = (r: DebitRow): DirectDebit => DirectDebit.restore({ ...r, amount: toNumber(r.amount), fee: toNumberOrNull(r.fee) });

const debitData = (d: DirectDebit) => ({
  merchantId: d.merchantId,
  mode: d.mode,
  mandateId: d.mandateId,
  amount: BigInt(d.amount),
  fee: d.fee === null ? null : BigInt(d.fee),
  currency: d.currency,
  reference: d.reference,
  narration: d.narration,
  status: d.status,
  idempotencyKey: d.idempotencyKey,
  requestHash: d.requestHash,
  processorReference: d.processorReference,
  failureCode: d.failureCode,
  failureMessage: d.failureMessage,
  settlementId: d.settlementId,
  createdAt: d.createdAt,
  updatedAt: d.updatedAt,
  completedAt: d.completedAt,
});

export class PrismaDirectDebitRepository implements DirectDebitRepository {
  constructor(private readonly db: Database) {}

  // ------------------------------------------------------------------------------ mandates

  async addMandate(m: Mandate) {
    await this.db.run((c) => c.mandate.create({ data: { id: m.id, ...mandateData(m) } }));
  }

  async updateMandate(m: Mandate) {
    await this.db.run((c) => c.mandate.update({ where: { id: m.id }, data: mandateData(m) }));
  }

  async getMandate(merchantId: string, mode: Mode, id: string) {
    const row = await this.db.client.mandate.findFirst({ where: { id, merchantId, mode } });
    return row ? toMandate(row) : null;
  }

  async getMandateByReference(merchantId: string, mode: Mode, reference: string) {
    const row = await this.db.client.mandate.findUnique({ where: { merchantId_mode_reference: { merchantId, mode, reference } } });
    return row ? toMandate(row) : null;
  }

  async getMandateByIdempotencyKey(merchantId: string, mode: Mode, idempotencyKey: string) {
    const row = await this.db.client.mandate.findUnique({
      where: { merchantId_mode_idempotencyKey: { merchantId, mode, idempotencyKey } },
    });
    return row ? toMandate(row) : null;
  }

  async findMandate(id: string) {
    const row = await this.db.client.mandate.findUnique({ where: { id } });
    return row ? toMandate(row) : null;
  }

  async findMandateByCode(code: string) {
    const row = await this.db.client.mandate.findUnique({ where: { code } });
    return row ? toMandate(row) : null;
  }

  // Lock, then read: the second statement sees the row as committed by whoever held the lock
  // before us (READ COMMITTED takes a fresh snapshot per statement).
  async lockMandate(id: string) {
    const locked = await this.db.client.$queryRaw<{ id: string }[]>`SELECT id FROM mandates WHERE id = ${id}::uuid FOR UPDATE`;
    if (locked.length === 0) return null;
    return toMandate(await this.db.client.mandate.findUniqueOrThrow({ where: { id } }));
  }

  async listMandates(merchantId: string, mode: Mode, status: MandateStatus | undefined, page: PageRequest) {
    const where = { merchantId, mode, ...(status && { status }) };
    const [rows, total] = await Promise.all([
      this.db.client.mandate.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: page.skip, take: page.take }),
      this.db.client.mandate.count({ where }),
    ]);
    return { items: rows.map(toMandate), total };
  }

  async expireDueMandates(now: Date, batchSize: number): Promise<number> {
    // Status is re-checked in the UPDATE itself, so a mandate authorized between the subquery
    // and the write is not touched.
    return this.db.client.$executeRaw`
      UPDATE mandates SET status = 'Expired', updated_at = ${now}::timestamptz
      WHERE status = 'Pending' AND id IN (
        SELECT id FROM mandates WHERE status = 'Pending' AND authorization_expires_at <= ${now}::timestamptz
        ORDER BY authorization_expires_at LIMIT ${batchSize})`;
  }

  // -------------------------------------------------------------------------------- debits

  async add(d: DirectDebit) {
    await this.db.run((c) => c.directDebit.create({ data: { id: d.id, ...debitData(d) } }));
  }

  async update(d: DirectDebit) {
    await this.db.run((c) => c.directDebit.update({ where: { id: d.id }, data: debitData(d) }));
  }

  async get(merchantId: string, mode: Mode, id: string) {
    const row = await this.db.client.directDebit.findFirst({ where: { id, merchantId, mode } });
    return row ? toDebit(row) : null;
  }

  async getByReference(merchantId: string, mode: Mode, reference: string) {
    const row = await this.db.client.directDebit.findUnique({ where: { merchantId_mode_reference: { merchantId, mode, reference } } });
    return row ? toDebit(row) : null;
  }

  async getByIdempotencyKey(merchantId: string, mode: Mode, idempotencyKey: string) {
    const row = await this.db.client.directDebit.findUnique({
      where: { merchantId_mode_idempotencyKey: { merchantId, mode, idempotencyKey } },
    });
    return row ? toDebit(row) : null;
  }

  async list(merchantId: string, mode: Mode, filter: DirectDebitFilter, page: PageRequest) {
    const where: Prisma.DirectDebitWhereInput = {
      merchantId,
      mode,
      ...(filter.mandateId && { mandateId: filter.mandateId }),
      ...(filter.status && { status: filter.status }),
    };
    const [rows, total] = await Promise.all([
      this.db.client.directDebit.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: page.skip, take: page.take }),
      this.db.client.directDebit.count({ where }),
    ]);
    return { items: rows.map(toDebit), total };
  }

  async lock(id: string) {
    const locked = await this.db.client.$queryRaw<{ id: string }[]>`SELECT id FROM direct_debits WHERE id = ${id}::uuid FOR UPDATE`;
    if (locked.length === 0) return null;
    return toDebit(await this.db.client.directDebit.findUniqueOrThrow({ where: { id } }));
  }

  async claimPending(take: number) {
    const locked = await this.db.client.$queryRaw<{ id: string }[]>`
      SELECT id FROM direct_debits WHERE status = 'Pending' ORDER BY created_at LIMIT ${take} FOR UPDATE SKIP LOCKED`;
    if (locked.length === 0) return [];
    const rows = await this.db.client.directDebit.findMany({ where: { id: { in: locked.map((l) => l.id) } }, orderBy: { createdAt: 'asc' } });
    return rows.map(toDebit);
  }

  async listProcessing(updatedBefore: Date, take: number) {
    const rows = await this.db.client.directDebit.findMany({
      where: { status: 'Processing', updatedAt: { lte: updatedBefore } },
      orderBy: { updatedAt: 'asc' },
      take,
    });
    return rows.map(toDebit);
  }

  async findSettlementGroups(completedBefore: Date, take: number): Promise<SettlementGroup[]> {
    const groups = await this.db.client.directDebit.groupBy({
      by: ['merchantId', 'mode', 'currency'],
      where: { status: 'Succeeded', settlementId: null, completedAt: { lte: completedBefore } },
      orderBy: [{ merchantId: 'asc' }, { mode: 'asc' }, { currency: 'asc' }],
      take,
    });
    return groups.map((g) => ({ merchantId: g.merchantId, mode: g.mode, currency: g.currency }));
  }

  async claimSettleable(group: SettlementGroup, completedBefore: Date, take: number) {
    const locked = await this.db.client.$queryRaw<{ id: string }[]>`
      SELECT id FROM direct_debits
      WHERE merchant_id = ${group.merchantId}::uuid AND mode = ${group.mode}::"mode" AND currency = ${group.currency}
        AND status = 'Succeeded' AND settlement_id IS NULL AND completed_at <= ${completedBefore}::timestamptz
      ORDER BY completed_at
      LIMIT ${take}
      FOR UPDATE SKIP LOCKED`;
    if (locked.length === 0) return [];
    const rows = await this.db.client.directDebit.findMany({
      where: { id: { in: locked.map((l) => l.id) } },
      orderBy: { completedAt: 'asc' },
    });
    return rows.map(toDebit);
  }
}
