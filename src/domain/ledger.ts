import { ConflictError, DomainError, type Fields, type Mode, newId } from './common.js';

/**
 * Sign convention: every entry's lines sum to zero, so the balances of all accounts in a
 * currency and mode always sum to zero too. Merchant balances are positive when Instantly owes
 * the merchant; `ProcessorClearing` is the mirror image — it goes negative as money collected
 * on merchants' behalf sits with the processor.
 *
 * - `MerchantPending`: merchant funds collected but not yet settled. Cannot be paid out.
 * - `MerchantAvailable`: merchant funds settled and available for payouts and refunds.
 * - `ProcessorClearing`: platform — funds held at the card processor / bank.
 * - `PlatformFees`: platform — fees earned.
 * - `RefundsInTransit`: platform — refunds taken from a merchant but not yet confirmed.
 * - `PayoutsInTransit`: platform — payouts taken from a merchant but not yet confirmed.
 */
export type LedgerAccountType =
  | 'MerchantPending'
  | 'MerchantAvailable'
  | 'ProcessorClearing'
  | 'PlatformFees'
  | 'RefundsInTransit'
  | 'PayoutsInTransit';

export const isMerchantAccount = (type: LedgerAccountType): boolean =>
  type === 'MerchantPending' || type === 'MerchantAvailable';

export type LedgerEntryKind =
  /** A card payment succeeded: processor → merchant pending, less the fee. */
  | 'Charge'
  /** Merchant pending → available after the settlement delay. */
  | 'Settlement'
  /** A refund was accepted: merchant → refunds in transit. */
  | 'Refund'
  /** The processor confirmed the refund: refunds in transit → processor. */
  | 'RefundCompleted'
  /** The processor rejected the refund: refunds in transit → merchant. */
  | 'RefundReversed'
  /** A bank transfer landed on a virtual account: processor → merchant pending, less the fee. */
  | 'VirtualAccountCredit'
  /** A debit against a customer's mandate succeeded: processor → merchant pending, less the fee. */
  | 'DirectDebit'
  /** A payout was accepted: merchant available → payouts in transit, plus the fee. */
  | 'Payout'
  /** The bank confirmed the payout: payouts in transit → processor. */
  | 'PayoutCompleted'
  /** The payout failed: payouts in transit and the fee → merchant available. */
  | 'PayoutReversed';

/** Identifies an account: merchant accounts have a merchant, platform accounts don't. */
export interface LedgerAccountKey {
  merchantId: string | null;
  mode: Mode;
  currency: string;
  type: LedgerAccountType;
}

export const ledgerKey = (merchantId: string, mode: Mode, currency: string, type: LedgerAccountType): LedgerAccountKey => ({
  merchantId: isMerchantAccount(type) ? merchantId : null,
  mode,
  currency,
  type,
});

export const keyString = (key: LedgerAccountKey): string =>
  `${key.merchantId ?? '-'}|${key.mode}|${key.currency}|${key.type}`;

export class LedgerAccount {
  id!: string;
  merchantId!: string | null;
  mode!: Mode;
  currency!: string;
  type!: LedgerAccountType;
  /**
   * Cached sum of this account's lines, kept for merchant accounts only and only ever changed
   * under a row lock. Platform accounts are written by every merchant's traffic; caching their
   * balance would make each one a global lock, so their balance is computed from their lines
   * when needed and this stays zero.
   */
  balance!: number;
  createdAt!: Date;
  updatedAt!: Date;

  static restore(props: Omit<Fields<LedgerAccount>, 'tracksBalance' | 'key'>): LedgerAccount {
    return Object.assign(new LedgerAccount(), props);
  }

  static open(key: LedgerAccountKey, now: Date): LedgerAccount {
    if (isMerchantAccount(key.type) !== (key.merchantId !== null))
      throw new DomainError('Merchant accounts need a merchant; platform accounts must not have one.');
    return LedgerAccount.restore({ id: newId(now), ...key, balance: 0, createdAt: now, updatedAt: now });
  }

  get tracksBalance(): boolean {
    return isMerchantAccount(this.type);
  }

  get key(): LedgerAccountKey {
    return { merchantId: this.merchantId, mode: this.mode, currency: this.currency, type: this.type };
  }

  /** @internal Applied only by `LedgerEntry.post`, on an account the caller has locked. */
  apply(amount: number, now: Date): void {
    if (!this.tracksBalance) return;

    const next = this.balance + amount;
    if (!Number.isSafeInteger(next)) throw new Error('Ledger balance overflow.');
    if (next < 0)
      throw new ConflictError(
        'insufficient_balance',
        `The ${this.type === 'MerchantAvailable' ? 'available' : 'pending'} balance is insufficient.`,
      );

    this.balance = next;
    this.updatedAt = now;
  }
}

export interface LedgerLine {
  id: string;
  entryId: string;
  accountId: string;
  /** Signed: positive increases the account's balance. */
  amount: number;
  /** The account's balance immediately after this line (merchant accounts only), for statements. */
  balanceAfter: number | null;
}

/**
 * One balanced movement of money. Entries are append-only: a mistake is corrected by a new,
 * opposite entry, never by editing or deleting one. Each (kind, source) pair can be posted
 * once, which makes every posting idempotent.
 */
export class LedgerEntry {
  id!: string;
  kind!: LedgerEntryKind;
  /** The payment, refund, transfer, credit or settlement this entry records. */
  sourceId!: string;
  merchantId!: string | null;
  mode!: Mode;
  currency!: string;
  createdAt!: Date;
  lines!: LedgerLine[];

  /**
   * Builds the entry and applies each line to its (already locked) account. Throws if the
   * lines don't balance or would take a merchant balance below zero.
   */
  static post(
    kind: LedgerEntryKind,
    sourceId: string,
    merchantId: string | null,
    legs: ReadonlyArray<readonly [LedgerAccount, number]>,
    now: Date,
  ): LedgerEntry {
    const nonZero = legs.filter(([, amount]) => amount !== 0);
    if (nonZero.length < 2) throw new DomainError('A ledger entry needs at least two non-zero lines.');
    if (nonZero.reduce((sum, [, amount]) => sum + amount, 0) !== 0)
      throw new DomainError("A ledger entry's lines must sum to zero.");
    if (new Set(nonZero.map(([a]) => `${a.mode}|${a.currency}`)).size !== 1)
      throw new DomainError('A ledger entry cannot span currencies or modes.');
    if (new Set(nonZero.map(([a]) => a.id)).size !== nonZero.length)
      throw new DomainError('A ledger entry may touch each account once.');

    const [first] = nonZero[0]!;
    const entry = Object.assign(new LedgerEntry(), {
      id: newId(now),
      kind,
      sourceId,
      merchantId,
      mode: first.mode,
      currency: first.currency,
      createdAt: now,
      lines: [] as LedgerLine[],
    });

    for (const [account, amount] of nonZero) {
      account.apply(amount, now);
      entry.lines.push({
        id: newId(now),
        entryId: entry.id,
        accountId: account.id,
        amount,
        balanceAfter: account.tracksBalance ? account.balance : null,
      });
    }
    return entry;
  }
}

/** A batch of a merchant's collected funds moved from pending to available. */
export class Settlement {
  id!: string;
  merchantId!: string;
  mode!: Mode;
  currency!: string;
  /** Amount moved. May be less than the items' net total if refunds already drew on pending funds. */
  amount!: number;
  paymentCount!: number;
  /** Virtual-account credits included alongside the payments. */
  creditCount!: number;
  /** Direct debits included alongside the payments. */
  debitCount!: number;
  createdAt!: Date;

  static restore(props: Fields<Settlement>): Settlement {
    return Object.assign(new Settlement(), props);
  }

  static create(
    merchantId: string,
    mode: Mode,
    currency: string,
    amount: number,
    counts: { payments: number; credits: number; debits: number },
    now: Date,
  ): Settlement {
    if (amount < 0) throw new DomainError('A settlement cannot be negative.');
    return Settlement.restore({
      id: newId(now),
      merchantId,
      mode,
      currency,
      amount,
      paymentCount: counts.payments,
      creditCount: counts.credits,
      debitCount: counts.debits,
      createdAt: now,
    });
  }
}
