import { DomainError } from '../domain/common.js';

export interface PaymentOptions {
  /** How long a payment waits for the customer when the request doesn't say. */
  defaultExpiryMinutes: number;
  /** Public origin of the hosted checkout, e.g. `https://pay.instantly.ng`. */
  checkoutBaseUrl: string;
}

export const MinExpiryMinutes = 5;
export const MaxExpiryMinutes = 7 * 24 * 60;

/** A currency's fee schedule. All amounts are in the currency's minor unit. */
export interface CurrencyFees {
  /** Percentage of a charge, in basis points (150 = 1.5%). */
  percentBps: number;
  /** Flat amount added to every charge at or above `flatWaivedBelow`. */
  flat: number;
  /** Charges below this amount don't pay the flat fee. */
  flatWaivedBelow: number;
  /** Maximum fee per charge; 0 means uncapped. */
  cap: number;
  /** Flat fee per payout to a bank account. */
  transferFlat: number;
  /** Percentage of a transfer received on a virtual account, in basis points. */
  virtualAccountPercentBps: number;
  /** Maximum fee per virtual-account credit; 0 means uncapped. */
  virtualAccountCap: number;
  /** Percentage of a successful direct debit, in basis points. */
  directDebitPercentBps: number;
  /** Maximum fee per direct debit; 0 means uncapped. */
  directDebitCap: number;
}

/** Defaults follow common Nigerian pricing. Overrides merge into these field by field. */
export const defaultFeeSchedules = (): Record<string, CurrencyFees> => ({
  NGN: {
    percentBps: 150,
    flat: 10_000,
    flatWaivedBelow: 250_000,
    cap: 200_000,
    transferFlat: 5_000,
    virtualAccountPercentBps: 100,
    virtualAccountCap: 30_000,
    directDebitPercentBps: 150,
    directDebitCap: 200_000,
  },
  USD: {
    percentBps: 390,
    flat: 0,
    flatWaivedBelow: 0,
    cap: 0,
    transferFlat: 0,
    virtualAccountPercentBps: 0,
    virtualAccountCap: 0,
    directDebitPercentBps: 0,
    directDebitCap: 0,
  },
});

/**
 * Fee schedules keyed by currency. A currency without a schedule is not supported: payments
 * in it are refused.
 */
export class Fees {
  constructor(readonly currencies: Record<string, CurrencyFees> = defaultFeeSchedules()) {}

  /** Merges partial overrides (e.g. from configuration) into the defaults. */
  static withOverrides(overrides: Record<string, Partial<CurrencyFees>> | undefined): Fees {
    const merged = defaultFeeSchedules();
    const empty: CurrencyFees = {
      percentBps: 0,
      flat: 0,
      flatWaivedBelow: 0,
      cap: 0,
      transferFlat: 0,
      virtualAccountPercentBps: 0,
      virtualAccountCap: 0,
      directDebitPercentBps: 0,
      directDebitCap: 0,
    };
    for (const [currency, schedule] of Object.entries(overrides ?? {}))
      merged[currency] = { ...(merged[currency] ?? empty), ...schedule };
    return new Fees(merged);
  }

  for(currency: string): CurrencyFees {
    const fees = Object.hasOwn(this.currencies, currency) ? this.currencies[currency] : undefined;
    if (!fees) throw new DomainError(`Currency '${currency}' is not supported.`, 'unsupported_currency');
    return fees;
  }

  /** Percentage (rounded half up) plus flat, capped, and never more than the amount itself. */
  chargeFee(amount: number, currency: string): number {
    const fees = this.for(currency);
    let fee = Math.floor((amount * fees.percentBps + 5_000) / 10_000);
    if (amount >= fees.flatWaivedBelow) fee += fees.flat;
    if (fees.cap > 0) fee = Math.min(fee, fees.cap);
    return Math.min(fee, amount);
  }

  virtualAccountFee(amount: number, currency: string): number {
    const fees = this.for(currency);
    return percentCapped(amount, fees.virtualAccountPercentBps, fees.virtualAccountCap);
  }

  directDebitFee(amount: number, currency: string): number {
    const fees = this.for(currency);
    return percentCapped(amount, fees.directDebitPercentBps, fees.directDebitCap);
  }
}

/** Percentage (rounded half up), capped (0 = uncapped), and never more than the amount itself. */
function percentCapped(amount: number, bps: number, cap: number): number {
  let fee = Math.floor((amount * bps + 5_000) / 10_000);
  if (cap > 0) fee = Math.min(fee, cap);
  return Math.min(fee, amount);
}

export interface SettlementOptions {
  /** How long collected funds stay pending before they become available. */
  delayMinutes: number;
}

const defaultRetrySchedule = [60, 300, 1_800, 7_200, 21_600, 43_200, 86_400];

export class WebhookOptions {
  /**
   * Wait after each failed attempt, in seconds. The number of entries plus one is the number
   * of attempts: by default 8 attempts over roughly 3 days.
   */
  readonly retryScheduleSeconds: number[];

  constructor(
    retryScheduleSeconds: number[] | undefined = undefined,
    readonly timeoutSeconds = 10,
    readonly batchSize = 20,
    /**
     * Allow deliveries to loopback and private-network addresses, and plain http for test-mode
     * endpoints. For local development only: in production a merchant could otherwise point a
     * webhook at Instantly's own internal services.
     */
    readonly allowPrivateNetworks = false,
  ) {
    this.retryScheduleSeconds = retryScheduleSeconds && retryScheduleSeconds.length > 0 ? retryScheduleSeconds : defaultRetrySchedule;
  }

  get maxAttempts(): number {
    return this.retryScheduleSeconds.length + 1;
  }

  /** Wait (ms) before the next attempt after `attemptsMade` failures, or null if there are none left. */
  retryDelayAfter(attemptsMade: number): number | null {
    return attemptsMade < this.maxAttempts ? this.retryScheduleSeconds[attemptsMade - 1]! * 1000 : null;
  }
}

/**
 * Virtual account numbers are issued under one bank code — in production, the partner bank
 * that holds the pooled account. The defaults are the simulator's.
 */
export interface VirtualAccountOptions {
  /** Three-digit code the NUBAN check digit is computed with. */
  bankCode: string;
  bankName: string;
  /** Bank transfers in Nigeria settle in naira. */
  currency: string;
}

export interface DirectDebitOptions {
  /** How long a customer has to authorize a new mandate with their bank. */
  authorizationWindowHours: number;
  /** Mandates debit Nigerian bank accounts, in naira. */
  currency: string;
}
