import type { Mode } from '../domain/common.js';
import {
  type LedgerAccount,
  type LedgerAccountKey,
  type LedgerAccountType,
  LedgerEntry,
  type LedgerEntryKind,
  keyString,
  ledgerKey,
} from '../domain/ledger.js';
import { settlementDto } from './dtos.js';
import { type PageRequest, normalizePage, paged } from './paging.js';
import type { Clock, LedgerRepository, LedgerSummaryRow, MerchantContext } from './ports.js';

export type LedgerLeg = readonly [LedgerAccountType, number];

/**
 * Posts balanced entries. Callers must already be inside `UnitOfWork.inTransaction`: the entry
 * and the balance changes are committed together with whatever state change caused them.
 */
export class LedgerService {
  constructor(
    private readonly ledger: LedgerRepository,
    private readonly clock: Clock,
  ) {}

  /** Row-locks a merchant's accounts in one currency so they can be read and then acted on. */
  async lockMerchantAccounts(merchantId: string, mode: Mode, currency: string): Promise<Record<'MerchantPending' | 'MerchantAvailable', LedgerAccount>> {
    const keys = (['MerchantPending', 'MerchantAvailable'] as const).map((t) => ledgerKey(merchantId, mode, currency, t));
    const locked = await this.ledger.lockAccounts(keys);
    return {
      MerchantPending: locked.get(keyString(keys[0]!))!,
      MerchantAvailable: locked.get(keyString(keys[1]!))!,
    };
  }

  async post(
    kind: LedgerEntryKind,
    sourceId: string,
    merchantId: string,
    mode: Mode,
    currency: string,
    legs: readonly LedgerLeg[],
  ): Promise<LedgerEntry> {
    const keyed = legs
      .filter(([, amount]) => amount !== 0)
      .map(([type, amount]) => ({ key: ledgerKey(merchantId, mode, currency, type), amount }));

    const unique = new Map<string, LedgerAccountKey>(keyed.map((l) => [keyString(l.key), l.key]));
    const accounts = await this.ledger.lockAccounts([...unique.values()]);

    const entry = LedgerEntry.post(
      kind,
      sourceId,
      merchantId,
      keyed.map((l) => [accounts.get(keyString(l.key))!, l.amount] as const),
      this.clock.now(),
    );

    await this.ledger.addEntry(entry, [...accounts.values()]);
    return entry;
  }
}

export class BalanceService {
  constructor(private readonly ledger: LedgerRepository) {}

  async getBalances(ctx: MerchantContext) {
    const accounts = await this.ledger.getMerchantAccounts(ctx.merchantId, ctx.mode);
    const currencies = [...new Set(accounts.map((a) => a.currency))].sort();
    return currencies.map((currency) => ({
      currency,
      pending: sum(accounts.filter((a) => a.currency === currency && a.type === 'MerchantPending')),
      available: sum(accounts.filter((a) => a.currency === currency && a.type === 'MerchantAvailable')),
    }));
  }

  async getStatement(ctx: MerchantContext, currency: string | undefined, page: Partial<PageRequest>) {
    const p = normalizePage(page);
    const { items, total } = await this.ledger.listStatement(ctx.merchantId, ctx.mode, currency, p);
    return paged(items, p, total);
  }

  async listSettlements(ctx: MerchantContext, page: Partial<PageRequest>) {
    const p = normalizePage(page);
    const { items, total } = await this.ledger.listSettlements(ctx.merchantId, ctx.mode, p);
    return paged(items.map(settlementDto), p, total);
  }
}

const sum = (accounts: LedgerAccount[]) => accounts.reduce((s, a) => s + a.balance, 0);

export interface LedgerReconciliationDto {
  balanced: boolean;
  accounts: LedgerSummaryRow[];
  problems: string[];
}

export class AdminLedgerService {
  constructor(private readonly ledger: LedgerRepository) {}

  /**
   * Checks the ledger's two invariants: every mode/currency sums to zero, and every merchant
   * account's cached balance equals the sum of its lines.
   */
  async reconcile(): Promise<LedgerReconciliationDto> {
    const accounts = await this.ledger.summarize();
    const problems: string[] = [];

    const groups = new Map<string, number>();
    for (const a of accounts) groups.set(`${a.mode}/${a.currency}`, (groups.get(`${a.mode}/${a.currency}`) ?? 0) + a.balance);
    for (const [group, total] of groups) if (total !== 0) problems.push(`${group} sums to ${total}, not zero.`);

    for (const a of accounts.filter((x) => x.merchantId !== null && x.balance !== x.cachedBalance))
      problems.push(
        `${a.account} for merchant ${a.merchantId} (${a.mode}/${a.currency}) caches ${a.cachedBalance} but its lines sum to ${a.balance}.`,
      );

    return { balanced: problems.length === 0, accounts, problems };
  }
}
