import { auditLogDto } from './dtos.js';
import { type PageRequest, normalizePage, paged } from './paging.js';
import type { AuditLogRepository, MerchantContext } from './ports.js';

export class AuditService {
  constructor(private readonly logs: AuditLogRepository) {}

  /** The calling merchant's own audit trail in the current mode, newest first. */
  listMine(ctx: MerchantContext, page: Partial<PageRequest>) {
    return this.listCore(ctx.merchantId, ctx, page);
  }

  /** The platform-wide audit trail, optionally for one merchant. */
  list(merchantId: string | undefined, page: Partial<PageRequest>) {
    return this.listCore(merchantId, undefined, page);
  }

  private async listCore(merchantId: string | undefined, ctx: MerchantContext | undefined, page: Partial<PageRequest>) {
    const p = normalizePage(page);
    const { items, total } = await this.logs.list(merchantId, ctx?.mode, p);
    return paged(items.map(auditLogDto), p, total);
  }
}
