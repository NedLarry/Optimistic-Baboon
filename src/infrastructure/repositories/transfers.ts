import type { PageRequest } from '../../application/paging.js';
import type { CreditWithAccount, SettlementGroup, TransferRepository, VirtualAccountRepository } from '../../application/ports.js';
import type { Mode } from '../../domain/common.js';
import { Transfer, TransferRecipient, type TransferStatus } from '../../domain/transfers.js';
import { VirtualAccount, VirtualAccountCredit, type VirtualAccountStatus } from '../../domain/virtual-accounts.js';
import type {
  Transfer as TransferRow,
  TransferRecipient as RecipientRow,
  VirtualAccount as VirtualAccountRow,
  VirtualAccountCredit as CreditRow,
} from '../../generated/prisma/client.js';
import { type Database, fromJson, toJson, toNumber } from '../database.js';

const toRecipient = (r: RecipientRow) => TransferRecipient.restore(r);
const toTransfer = (r: TransferRow) => Transfer.restore({ ...r, amount: toNumber(r.amount), fee: toNumber(r.fee) });

const transferData = (t: Transfer) => ({
  merchantId: t.merchantId,
  mode: t.mode,
  recipientId: t.recipientId,
  amount: BigInt(t.amount),
  fee: BigInt(t.fee),
  currency: t.currency,
  reference: t.reference,
  reason: t.reason,
  status: t.status,
  idempotencyKey: t.idempotencyKey,
  requestHash: t.requestHash,
  processorReference: t.processorReference,
  failureReason: t.failureReason,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
  completedAt: t.completedAt,
});

export class PrismaTransferRepository implements TransferRepository {
  constructor(private readonly db: Database) {}

  async addRecipient(r: TransferRecipient) {
    await this.db.run((c) =>
      c.transferRecipient.create({
        data: {
          id: r.id,
          merchantId: r.merchantId,
          mode: r.mode,
          currency: r.currency,
          bankCode: r.bankCode,
          bankName: r.bankName,
          accountNumber: r.accountNumber,
          accountName: r.accountName,
          createdAt: r.createdAt,
          deletedAt: r.deletedAt,
        },
      }),
    );
  }

  async updateRecipient(r: TransferRecipient) {
    await this.db.run((c) => c.transferRecipient.update({ where: { id: r.id }, data: { deletedAt: r.deletedAt } }));
  }

  async add(t: Transfer) {
    await this.db.run((c) => c.transfer.create({ data: { id: t.id, ...transferData(t) } }));
  }

  async update(t: Transfer) {
    await this.db.run((c) => c.transfer.update({ where: { id: t.id }, data: transferData(t) }));
  }

  async getRecipient(merchantId: string, mode: Mode, id: string) {
    const row = await this.db.client.transferRecipient.findFirst({ where: { id, merchantId, mode } });
    return row ? toRecipient(row) : null;
  }

  async findRecipient(id: string) {
    const row = await this.db.client.transferRecipient.findUnique({ where: { id } });
    return row ? toRecipient(row) : null;
  }

  async findActiveRecipient(merchantId: string, mode: Mode, bankCode: string, accountNumber: string) {
    const row = await this.db.client.transferRecipient.findFirst({
      where: { merchantId, mode, bankCode, accountNumber, deletedAt: null },
      orderBy: { createdAt: 'asc' },
    });
    return row ? toRecipient(row) : null;
  }

  async listRecipients(merchantId: string, mode: Mode) {
    const rows = await this.db.client.transferRecipient.findMany({
      where: { merchantId, mode, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toRecipient);
  }

  async get(merchantId: string, mode: Mode, id: string) {
    const row = await this.db.client.transfer.findFirst({ where: { id, merchantId, mode } });
    return row ? toTransfer(row) : null;
  }

  async getByReference(merchantId: string, mode: Mode, reference: string) {
    const row = await this.db.client.transfer.findUnique({ where: { merchantId_mode_reference: { merchantId, mode, reference } } });
    return row ? toTransfer(row) : null;
  }

  async getByIdempotencyKey(merchantId: string, mode: Mode, idempotencyKey: string) {
    const row = await this.db.client.transfer.findUnique({ where: { merchantId_mode_idempotencyKey: { merchantId, mode, idempotencyKey } } });
    return row ? toTransfer(row) : null;
  }

  async list(merchantId: string, mode: Mode, status: TransferStatus | undefined, page: PageRequest) {
    const where = { merchantId, mode, ...(status && { status }) };
    const [rows, total] = await Promise.all([
      this.db.client.transfer.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: page.skip, take: page.take }),
      this.db.client.transfer.count({ where }),
    ]);
    return { items: rows.map(toTransfer), total };
  }

  async lock(id: string) {
    const locked = await this.db.client.$queryRaw<{ id: string }[]>`SELECT id FROM transfers WHERE id = ${id}::uuid FOR UPDATE`;
    if (locked.length === 0) return null;
    return toTransfer(await this.db.client.transfer.findUniqueOrThrow({ where: { id } }));
  }

  async claimPending(take: number) {
    const locked = await this.db.client.$queryRaw<{ id: string }[]>`
      SELECT id FROM transfers WHERE status = 'Pending' ORDER BY created_at LIMIT ${take} FOR UPDATE SKIP LOCKED`;
    if (locked.length === 0) return [];
    const rows = await this.db.client.transfer.findMany({ where: { id: { in: locked.map((l) => l.id) } }, orderBy: { createdAt: 'asc' } });
    return rows.map(toTransfer);
  }

  async listProcessing(updatedBefore: Date, take: number) {
    const rows = await this.db.client.transfer.findMany({
      where: { status: 'Processing', updatedAt: { lte: updatedBefore } },
      orderBy: { updatedAt: 'asc' },
      take,
    });
    return rows.map(toTransfer);
  }
}

const toAccount = (r: VirtualAccountRow) => VirtualAccount.restore({ ...r, metadata: fromJson(r.metadata) });
const toCredit = (r: CreditRow) => VirtualAccountCredit.restore({ ...r, amount: toNumber(r.amount), fee: toNumber(r.fee) });

export class PrismaVirtualAccountRepository implements VirtualAccountRepository {
  constructor(private readonly db: Database) {}

  async add(a: VirtualAccount) {
    await this.db.run((c) =>
      c.virtualAccount.create({
        data: {
          id: a.id,
          merchantId: a.merchantId,
          mode: a.mode,
          accountReference: a.accountReference,
          customerName: a.customerName,
          customerEmail: a.customerEmail,
          accountName: a.accountName,
          accountNumber: a.accountNumber,
          bankCode: a.bankCode,
          bankName: a.bankName,
          currency: a.currency,
          metadata: toJson(a.metadata),
          status: a.status,
          createdAt: a.createdAt,
          updatedAt: a.updatedAt,
        },
      }),
    );
  }

  async update(a: VirtualAccount) {
    await this.db.run((c) => c.virtualAccount.update({ where: { id: a.id }, data: { status: a.status, updatedAt: a.updatedAt } }));
  }

  async addCredit(cr: VirtualAccountCredit) {
    await this.db.run((c) =>
      c.virtualAccountCredit.create({
        data: {
          id: cr.id,
          merchantId: cr.merchantId,
          mode: cr.mode,
          virtualAccountId: cr.virtualAccountId,
          amount: BigInt(cr.amount),
          fee: BigInt(cr.fee),
          currency: cr.currency,
          sessionId: cr.sessionId,
          senderName: cr.senderName,
          senderAccountNumber: cr.senderAccountNumber,
          senderBankName: cr.senderBankName,
          narration: cr.narration,
          receivedAt: cr.receivedAt,
          settlementId: cr.settlementId,
        },
      }),
    );
  }

  async updateCredit(cr: VirtualAccountCredit) {
    await this.db.run((c) => c.virtualAccountCredit.update({ where: { id: cr.id }, data: { settlementId: cr.settlementId } }));
  }

  async get(merchantId: string, mode: Mode, id: string) {
    const row = await this.db.client.virtualAccount.findFirst({ where: { id, merchantId, mode } });
    return row ? toAccount(row) : null;
  }

  async getByReference(merchantId: string, mode: Mode, accountReference: string) {
    const row = await this.db.client.virtualAccount.findUnique({
      where: { merchantId_mode_accountReference: { merchantId, mode, accountReference } },
    });
    return row ? toAccount(row) : null;
  }

  async findByAccountNumber(accountNumber: string) {
    const row = await this.db.client.virtualAccount.findUnique({ where: { accountNumber } });
    return row ? toAccount(row) : null;
  }

  async list(merchantId: string, mode: Mode, status: VirtualAccountStatus | undefined, page: PageRequest) {
    const where = { merchantId, mode, ...(status && { status }) };
    const [rows, total] = await Promise.all([
      this.db.client.virtualAccount.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: page.skip, take: page.take }),
      this.db.client.virtualAccount.count({ where }),
    ]);
    return { items: rows.map(toAccount), total };
  }

  async getCredit(merchantId: string, mode: Mode, id: string): Promise<CreditWithAccount | null> {
    const row = await this.db.client.virtualAccountCredit.findFirst({ where: { id, merchantId, mode }, include: { virtualAccount: true } });
    return row ? { credit: toCredit(row), account: toAccount(row.virtualAccount) } : null;
  }

  async getCreditBySessionId(mode: Mode, sessionId: string) {
    const row = await this.db.client.virtualAccountCredit.findUnique({ where: { mode_sessionId: { mode, sessionId } } });
    return row ? toCredit(row) : null;
  }

  async listCredits(merchantId: string, mode: Mode, virtualAccountId: string | undefined, page: PageRequest) {
    const where = { merchantId, mode, ...(virtualAccountId && { virtualAccountId }) };
    const [rows, total] = await Promise.all([
      this.db.client.virtualAccountCredit.findMany({
        where,
        include: { virtualAccount: true },
        orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
        skip: page.skip,
        take: page.take,
      }),
      this.db.client.virtualAccountCredit.count({ where }),
    ]);
    return { items: rows.map((r) => ({ credit: toCredit(r), account: toAccount(r.virtualAccount) })), total };
  }

  async findSettlementGroups(receivedBefore: Date, take: number): Promise<SettlementGroup[]> {
    const groups = await this.db.client.virtualAccountCredit.groupBy({
      by: ['merchantId', 'mode', 'currency'],
      where: { settlementId: null, receivedAt: { lte: receivedBefore } },
      orderBy: [{ merchantId: 'asc' }, { mode: 'asc' }, { currency: 'asc' }],
      take,
    });
    return groups.map((g) => ({ merchantId: g.merchantId, mode: g.mode, currency: g.currency }));
  }

  async claimSettleableCredits(group: SettlementGroup, receivedBefore: Date, take: number) {
    const locked = await this.db.client.$queryRaw<{ id: string }[]>`
      SELECT id FROM virtual_account_credits
      WHERE merchant_id = ${group.merchantId}::uuid AND mode = ${group.mode}::"mode" AND currency = ${group.currency}
        AND settlement_id IS NULL AND received_at <= ${receivedBefore}::timestamptz
      ORDER BY received_at
      LIMIT ${take}
      FOR UPDATE SKIP LOCKED`;
    if (locked.length === 0) return [];
    const rows = await this.db.client.virtualAccountCredit.findMany({
      where: { id: { in: locked.map((l) => l.id) } },
      orderBy: { receivedAt: 'asc' },
    });
    return rows.map(toCredit);
  }
}
