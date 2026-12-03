import type { PageRequest } from '../../application/paging.js';
import type { Clock, DeliveryWithAttempts, LedgerRepository, LedgerSummaryRow, StatementLine, WebhookRepository } from '../../application/ports.js';
import type { Mode } from '../../domain/common.js';
import { newId } from '../../domain/common.js';
import { LedgerAccount, type LedgerAccountKey, type LedgerEntry, Settlement, isMerchantAccount, keyString } from '../../domain/ledger.js';
import { WebhookDelivery, WebhookEndpoint, type WebhookAttempt, type WebhookEvent } from '../../domain/webhooks.js';
import {
  Prisma,
  type LedgerAccount as AccountRow,
  type WebhookDelivery as DeliveryRow,
} from '../../generated/prisma/client.js';
import { type Database, toNumber, toNumberOrNull } from '../database.js';

const toAccount = (r: AccountRow) => LedgerAccount.restore({ ...r, balance: toNumber(r.balance) });

export class PrismaLedgerRepository implements LedgerRepository {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  async lockAccounts(keys: LedgerAccountKey[]): Promise<Map<string, LedgerAccount>> {
    if (keys.length === 0) return new Map();

    const first = keys[0]!;
    const merchantIds = new Set(keys.map((k) => k.merchantId).filter((id) => id !== null));
    if (keys.some((k) => k.mode !== first.mode || k.currency !== first.currency) || merchantIds.size > 1)
      throw new Error('All accounts in one posting must share a merchant, mode and currency.');

    const { mode, currency } = first;
    const [merchantId] = merchantIds;
    const c = this.db.client;

    // Opens missing accounts. Safe under concurrency: a racing insert is a no-op.
    const now = this.clock.now();
    await c.$executeRaw`
      INSERT INTO ledger_accounts (id, merchant_id, mode, currency, type, balance, created_at, updated_at)
      VALUES ${Prisma.join(
        keys.map(
          (k) =>
            Prisma.sql`(${newId(now)}::uuid, ${k.merchantId}::uuid, ${k.mode}::"mode", ${k.currency}, ${k.type}::"ledger_account_type", 0, ${now}::timestamptz, ${now}::timestamptz)`,
        ),
      )}
      ON CONFLICT DO NOTHING`;

    const merchantTypes = keys.filter((k) => isMerchantAccount(k.type)).map((k) => k.type);
    const platformTypes = keys.filter((k) => !isMerchantAccount(k.type)).map((k) => k.type);

    // Merchant accounts are locked, in id order so two postings can't deadlock. Platform
    // accounts are only read: every merchant's traffic touches them, so locking them would
    // serialise the whole platform.
    if (merchantTypes.length > 0)
      await c.$queryRaw`
        SELECT id FROM ledger_accounts
        WHERE merchant_id = ${merchantId}::uuid AND mode = ${mode}::"mode" AND currency = ${currency}
          AND type::text IN (${Prisma.join(merchantTypes)})
        ORDER BY id
        FOR UPDATE`;

    const rows = await c.ledgerAccount.findMany({
      where: {
        mode,
        currency,
        OR: [
          ...(merchantTypes.length > 0 ? [{ merchantId: merchantId!, type: { in: merchantTypes } }] : []),
          ...(platformTypes.length > 0 ? [{ merchantId: null, type: { in: platformTypes } }] : []),
        ],
      },
    });
    return new Map(rows.map((r) => [keyString(toAccount(r).key), toAccount(r)]));
  }

  async addEntry(entry: LedgerEntry, accounts: LedgerAccount[]): Promise<void> {
    await this.db.run((c) =>
      c.ledgerEntry.create({
        data: {
          id: entry.id,
          kind: entry.kind,
          sourceId: entry.sourceId,
          merchantId: entry.merchantId,
          mode: entry.mode,
          currency: entry.currency,
          createdAt: entry.createdAt,
          lines: {
            createMany: {
              data: entry.lines.map((l) => ({
                id: l.id,
                accountId: l.accountId,
                amount: BigInt(l.amount),
                balanceAfter: l.balanceAfter === null ? null : BigInt(l.balanceAfter),
              })),
            },
          },
        },
      }),
    );

    const touched = new Set(entry.lines.map((l) => l.accountId));
    for (const account of accounts.filter((a) => a.tracksBalance && touched.has(a.id)))
      await this.db.run((c) =>
        c.ledgerAccount.update({ where: { id: account.id }, data: { balance: BigInt(account.balance), updatedAt: account.updatedAt } }),
      );
  }

  async addSettlement(s: Settlement): Promise<void> {
    await this.db.run((c) =>
      c.settlement.create({
        data: {
          id: s.id,
          merchantId: s.merchantId,
          mode: s.mode,
          currency: s.currency,
          amount: BigInt(s.amount),
          paymentCount: s.paymentCount,
          creditCount: s.creditCount,
          debitCount: s.debitCount,
          createdAt: s.createdAt,
        },
      }),
    );
  }

  async getMerchantAccounts(merchantId: string, mode: Mode) {
    return (await this.db.client.ledgerAccount.findMany({ where: { merchantId, mode } })).map(toAccount);
  }

  async listStatement(merchantId: string, mode: Mode, currency: string | undefined, page: PageRequest) {
    const where: Prisma.LedgerLineWhereInput = { account: { merchantId, mode, ...(currency && { currency }) } };
    const [rows, total] = await Promise.all([
      this.db.client.ledgerLine.findMany({
        where,
        include: { account: true, entry: true },
        orderBy: [{ entry: { createdAt: 'desc' } }, { id: 'desc' }],
        skip: page.skip,
        take: page.take,
      }),
      this.db.client.ledgerLine.count({ where }),
    ]);
    const items: StatementLine[] = rows.map((r) => ({
      entryId: r.entry.id,
      kind: r.entry.kind,
      sourceId: r.entry.sourceId,
      account: r.account.type === 'MerchantPending' ? 'pending' : 'available',
      currency: r.account.currency,
      amount: toNumber(r.amount),
      balanceAfter: toNumberOrNull(r.balanceAfter),
      createdAt: r.entry.createdAt,
    }));
    return { items, total };
  }

  async summarize(): Promise<LedgerSummaryRow[]> {
    const rows = await this.db.client.$queryRaw<
      { mode: string; currency: string; account: string; merchant_id: string | null; balance: bigint; cached: bigint }[]
    >`
      SELECT a.mode::text AS mode, a.currency, a.type::text AS account, a.merchant_id,
             COALESCE(SUM(l.amount), 0)::bigint AS balance, a.balance AS cached
      FROM ledger_accounts a
      LEFT JOIN ledger_lines l ON l.account_id = a.id
      GROUP BY a.id
      ORDER BY a.mode, a.currency, a.type, a.merchant_id`;
    return rows.map((r) => ({
      mode: r.mode,
      currency: r.currency,
      account: r.account,
      merchantId: r.merchant_id,
      balance: toNumber(BigInt(r.balance)),
      cachedBalance: toNumber(BigInt(r.cached)),
    }));
  }

  async listSettlements(merchantId: string, mode: Mode, page: PageRequest) {
    const where = { merchantId, mode };
    const [rows, total] = await Promise.all([
      this.db.client.settlement.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: page.skip, take: page.take }),
      this.db.client.settlement.count({ where }),
    ]);
    return { items: rows.map((r) => Settlement.restore({ ...r, amount: toNumber(r.amount) })), total };
  }
}

const toDelivery = (r: DeliveryRow) => WebhookDelivery.restore(r);

export class PrismaWebhookRepository implements WebhookRepository {
  constructor(private readonly db: Database) {}

  async getEndpoint(merchantId: string, mode: Mode) {
    const row = await this.db.client.webhookEndpoint.findUnique({ where: { merchantId_mode: { merchantId, mode } } });
    return row ? WebhookEndpoint.restore(row) : null;
  }

  async getEndpointById(endpointId: string) {
    const row = await this.db.client.webhookEndpoint.findUnique({ where: { id: endpointId } });
    return row ? WebhookEndpoint.restore(row) : null;
  }

  async addEndpoint(e: WebhookEndpoint) {
    await this.db.run((c) =>
      c.webhookEndpoint.create({
        data: {
          id: e.id,
          merchantId: e.merchantId,
          mode: e.mode,
          url: e.url,
          secret: e.secret,
          previousSecret: e.previousSecret,
          previousSecretExpiresAt: e.previousSecretExpiresAt,
          createdAt: e.createdAt,
          updatedAt: e.updatedAt,
        },
      }),
    );
  }

  async updateEndpoint(e: WebhookEndpoint) {
    await this.db.run((c) =>
      c.webhookEndpoint.update({
        where: { id: e.id },
        data: {
          url: e.url,
          secret: e.secret,
          previousSecret: e.previousSecret,
          previousSecretExpiresAt: e.previousSecretExpiresAt,
          updatedAt: e.updatedAt,
        },
      }),
    );
  }

  async removeEndpoint(endpointId: string) {
    await this.db.run((c) => c.webhookEndpoint.delete({ where: { id: endpointId } }));
  }

  async addEvent(e: WebhookEvent) {
    await this.db.run((c) => c.webhookEvent.create({ data: e }));
  }

  async addDelivery(d: WebhookDelivery) {
    await this.db.run((c) => c.webhookDelivery.create({ data: deliveryData(d) }));
  }

  async updateDelivery(d: WebhookDelivery) {
    const { id, ...data } = deliveryData(d);
    await this.db.run((c) => c.webhookDelivery.update({ where: { id }, data }));
  }

  async addAttempt(a: WebhookAttempt) {
    await this.db.run((c) => c.webhookAttempt.create({ data: a }));
  }

  async getEvent(merchantId: string, mode: Mode, eventId: string) {
    return this.db.client.webhookEvent.findFirst({ where: { id: eventId, merchantId, mode } });
  }

  async getEventById(eventId: string) {
    return this.db.client.webhookEvent.findUnique({ where: { id: eventId } });
  }

  async listEvents(merchantId: string, mode: Mode, type: string | undefined, page: PageRequest) {
    const where = { merchantId, mode, ...(type && { type }) };
    const [items, total] = await Promise.all([
      this.db.client.webhookEvent.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: page.skip, take: page.take }),
      this.db.client.webhookEvent.count({ where }),
    ]);
    return { items, total };
  }

  async getDeliveries(eventId: string): Promise<DeliveryWithAttempts[]> {
    const rows = await this.db.client.webhookDelivery.findMany({
      where: { eventId },
      include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(({ attempts, ...d }) => ({ delivery: toDelivery(d), attempts }));
  }

  async leaseDue(now: Date, take: number, leaseToken: string, leaseExpiresAt: Date) {
    const due = await this.db.client.$queryRaw<{ id: string }[]>`
      SELECT id FROM webhook_deliveries
      WHERE status = 'Pending' AND next_attempt_at <= ${now}::timestamptz
        AND (lease_expires_at IS NULL OR lease_expires_at < ${now}::timestamptz)
      ORDER BY next_attempt_at
      LIMIT ${take}
      FOR UPDATE SKIP LOCKED`;
    if (due.length === 0) return [];

    const ids = due.map((d) => d.id);
    await this.db.client.webhookDelivery.updateMany({ where: { id: { in: ids } }, data: { leaseToken, leaseExpiresAt } });
    const rows = await this.db.client.webhookDelivery.findMany({ where: { id: { in: ids } }, orderBy: { nextAttemptAt: 'asc' } });
    return rows.map(toDelivery);
  }

  async lockDelivery(deliveryId: string) {
    const locked = await this.db.client.$queryRaw<{ id: string }[]>`
      SELECT id FROM webhook_deliveries WHERE id = ${deliveryId}::uuid FOR UPDATE`;
    if (locked.length === 0) return null;
    return toDelivery(await this.db.client.webhookDelivery.findUniqueOrThrow({ where: { id: deliveryId } }));
  }

  async abandonPending(endpointId: string, reason: string, now: Date) {
    await this.db.client.webhookDelivery.updateMany({
      where: { endpointId, status: 'Pending' },
      data: { status: 'Failed', lastError: reason, leaseToken: null, leaseExpiresAt: null, completedAt: now },
    });
  }
}

const deliveryData = (d: WebhookDelivery) => ({
  id: d.id,
  eventId: d.eventId,
  merchantId: d.merchantId,
  endpointId: d.endpointId,
  status: d.status,
  attemptCount: d.attemptCount,
  nextAttemptAt: d.nextAttemptAt,
  leaseToken: d.leaseToken,
  leaseExpiresAt: d.leaseExpiresAt,
  lastStatusCode: d.lastStatusCode,
  lastError: d.lastError,
  createdAt: d.createdAt,
  completedAt: d.completedAt,
});
