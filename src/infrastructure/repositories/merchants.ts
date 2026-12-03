import type { ApiKeyRepository, AuditLogRepository, MerchantRepository } from '../../application/ports.js';
import type { PageRequest } from '../../application/paging.js';
import type { AuditLog } from '../../domain/audit.js';
import type { Mode } from '../../domain/common.js';
import { ApiKey, type ApiKeyKind, Merchant } from '../../domain/merchants.js';
import type { ApiKey as ApiKeyRow, Merchant as MerchantRow } from '../../generated/prisma/client.js';
import type { Database } from '../database.js';

const toMerchant = (r: MerchantRow) => Merchant.restore(r);
const toApiKey = (r: ApiKeyRow) => ApiKey.restore(r);

export class PrismaMerchantRepository implements MerchantRepository {
  constructor(private readonly db: Database) {}

  async add(m: Merchant): Promise<void> {
    await this.db.run((c) =>
      c.merchant.create({ data: { id: m.id, name: m.name, email: m.email, liveEnabled: m.liveEnabled, createdAt: m.createdAt } }),
    );
  }

  async update(m: Merchant): Promise<void> {
    await this.db.run((c) => c.merchant.update({ where: { id: m.id }, data: { name: m.name, email: m.email, liveEnabled: m.liveEnabled } }));
  }

  async getById(id: string): Promise<Merchant | null> {
    const row = await this.db.client.merchant.findUnique({ where: { id } });
    return row ? toMerchant(row) : null;
  }
}

export class PrismaApiKeyRepository implements ApiKeyRepository {
  constructor(private readonly db: Database) {}

  async add(k: ApiKey): Promise<void> {
    await this.db.run((c) =>
      c.apiKey.create({
        data: {
          id: k.id,
          merchantId: k.merchantId,
          mode: k.mode,
          kind: k.kind,
          keyHash: k.keyHash,
          last4: k.last4,
          createdAt: k.createdAt,
          revokedAt: k.revokedAt,
        },
      }),
    );
  }

  async findActiveByHash(keyHash: string) {
    const row = await this.db.client.apiKey.findFirst({ where: { keyHash, revokedAt: null }, include: { merchant: true } });
    return row ? { key: toApiKey(row), merchant: toMerchant(row.merchant) } : null;
  }

  async revokeActive(merchantId: string, mode: Mode, kind: ApiKeyKind, now: Date): Promise<number> {
    const { count } = await this.db.run((c) =>
      c.apiKey.updateMany({ where: { merchantId, mode, kind, revokedAt: null }, data: { revokedAt: now } }),
    );
    return count;
  }
}

export class PrismaAuditLogRepository implements AuditLogRepository {
  constructor(private readonly db: Database) {}

  async add(log: AuditLog): Promise<void> {
    // Never inside a request's transaction: the audit write must survive a rolled-back request.
    await this.db.prisma.auditLog.create({ data: log });
  }

  async list(merchantId: string | undefined, mode: Mode | undefined, page: PageRequest) {
    const where = { ...(merchantId !== undefined && { merchantId }), ...(mode !== undefined && { mode }) };
    const [items, total] = await Promise.all([
      this.db.client.auditLog.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: page.skip, take: page.take }),
      this.db.client.auditLog.count({ where }),
    ]);
    return { items: items as AuditLog[], total };
  }
}
