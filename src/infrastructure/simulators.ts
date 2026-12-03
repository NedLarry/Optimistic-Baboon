import { randomUUID } from 'node:crypto';
import {
  type AccountNameLookup,
  type ChargeRequest,
  type ChargeResult,
  ChargeResults,
  type DebitRequest,
  type DirectDebitProcessor,
  type PaymentProcessor,
  type PayoutProcessor,
  type PayoutRequest,
  type RefundRequest,
} from '../application/ports.js';
import type { Mode } from '../domain/common.js';

const ref = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`;

export const TestCards = {
  Approved: '4242424242424242',
  Declined: '4000000000000002',
  InsufficientFunds: '4000000000009995',
  Expired: '4000000000000069',
  NoResponse: '4000000000000119',
  RefundDeclined: '4000000000000077',
  RefundNoResponse: '4000000000000085',
} as const;

/**
 * Stands in for a card acquirer. The outcome is chosen by the card number, so every path
 * through checkout can be exercised on purpose:
 *
 * | Card                | Outcome                                                  |
 * | ------------------- | -------------------------------------------------------- |
 * | 4000 0000 0000 0002 | declined — card_declined                                 |
 * | 4000 0000 0000 9995 | declined — insufficient_funds                            |
 * | 4000 0000 0000 0069 | declined — expired_card                                  |
 * | 4000 0000 0000 0119 | no answer — payment stays Processing for reconciliation  |
 * | 4000 0000 0000 0077 | approved, but refunds of it are declined                 |
 * | 4000 0000 0000 0085 | approved, but refunds of it never get an answer          |
 * | any other valid one | approved (e.g. 4242 4242 4242 4242)                      |
 *
 * Replace it with a real acquirer by implementing `PaymentProcessor` and changing the wiring in
 * `container.ts`; nothing in the application layer changes.
 */
export class SimulatedPaymentProcessor implements PaymentProcessor {
  async chargeCard(request: ChargeRequest): Promise<ChargeResult> {
    const reference = ref('sim_ch');
    switch (request.card.number) {
      case TestCards.Declined:
        return ChargeResults.declined(reference, 'card_declined', 'Your card was declined.');
      case TestCards.InsufficientFunds:
        return ChargeResults.declined(reference, 'insufficient_funds', 'Your card has insufficient funds.');
      case TestCards.Expired:
        return ChargeResults.declined(reference, 'expired_card', 'Your card has expired.');
      case TestCards.NoResponse:
        throw new Error('Simulated processor timeout.');
      default:
        return ChargeResults.approved(reference);
    }
  }

  async refund(request: RefundRequest): Promise<ChargeResult> {
    const reference = ref('sim_re');
    // Only the last four digits are known by refund time, which is all these need.
    if (request.cardLast4 === TestCards.RefundDeclined.slice(-4))
      return ChargeResults.declined(reference, 'refund_declined', 'The card issuer declined the refund.');
    if (request.cardLast4 === TestCards.RefundNoResponse.slice(-4)) throw new Error('Simulated processor timeout.');
    return ChargeResults.approved(reference);
  }
}

export const TestAccounts = {
  NotFound: '0000000000',
  /** Closed: payouts to it fail, and so do debits from it. */
  PayoutFails: '0000000002',
  DebitInsufficientFunds: '0000000003',
  PayoutNoResponse: '0000000005',
  DebitNoResponse: '0000000006',
} as const;

/**
 * Stands in for the bank network: account-name lookup, payout rails and direct debit. (Which
 * banks exist comes from banks.json, through Redis — see `infrastructure/banks.ts`.) Test
 * account numbers choose the outcome:
 *
 * | Account    | Outcome                                                              |
 * | ---------- | -------------------------------------------------------------------- |
 * | 0000000000 | lookup fails — no such account                                        |
 * | 0000000002 | account closed — payouts to it and debits from it fail               |
 * | 0000000003 | debits declined — insufficient_funds                                 |
 * | 0000000005 | payouts never get an answer                                          |
 * | 0000000006 | debits never get an answer                                           |
 * | any other  | resolves to `TEST ACCOUNT ####`; payouts and debits succeed          |
 */
export class SimulatedBankNetwork implements AccountNameLookup, PayoutProcessor, DirectDebitProcessor {
  async resolveAccountName(_mode: Mode, _bankCode: string, accountNumber: string): Promise<string | null> {
    return accountNumber === TestAccounts.NotFound ? null : `TEST ACCOUNT ${accountNumber.slice(-4)}`;
  }

  async send(request: PayoutRequest): Promise<ChargeResult> {
    const reference = ref('sim_tr');
    if (request.accountNumber === TestAccounts.PayoutFails)
      return ChargeResults.declined(reference, 'account_closed', 'The destination account is closed.');
    if (request.accountNumber === TestAccounts.PayoutNoResponse) throw new Error('Simulated bank timeout.');
    return ChargeResults.approved(reference);
  }

  async debit(request: DebitRequest): Promise<ChargeResult> {
    const reference = ref('sim_dd');
    switch (request.accountNumber) {
      case TestAccounts.PayoutFails:
        return ChargeResults.declined(reference, 'account_closed', "The customer's account is closed.");
      case TestAccounts.DebitInsufficientFunds:
        return ChargeResults.declined(reference, 'insufficient_funds', "The customer's account has insufficient funds.");
      case TestAccounts.DebitNoResponse:
        throw new Error('Simulated bank timeout.');
      default:
        return ChargeResults.approved(reference);
    }
  }
}
