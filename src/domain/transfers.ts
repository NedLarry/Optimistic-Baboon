import { ConflictError, DomainError, type Fields, type Mode, Money, isBlank, newId, truncate } from './common.js';

/**
 * ```
 * Pending ──► Processing ──► Succeeded
 *  (funds        │
 *   reserved)    └─────────► Failed   (funds and fee returned)
 * ```
 * A transfer is claimed as Processing before it is sent and stays there if the bank's answer
 * is ambiguous: it is never sent twice and never refunded on a guess.
 */
export type TransferStatus = 'Pending' | 'Processing' | 'Succeeded' | 'Failed';
export const TransferStatuses: readonly TransferStatus[] = ['Pending', 'Processing', 'Succeeded', 'Failed'];

export class Transfer {
  static readonly MaxReferenceLength = 100;
  static readonly MaxReasonLength = 200;

  id!: string;
  merchantId!: string;
  mode!: Mode;
  recipientId!: string;
  amount!: number;
  /** Instantly's fee, taken from the merchant on top of `amount`. */
  fee!: number;
  currency!: string;
  /** The merchant's own reference. Unique per merchant and mode. */
  reference!: string;
  reason!: string | null;
  status!: TransferStatus;
  idempotencyKey!: string;
  requestHash!: string;
  processorReference!: string | null;
  failureReason!: string | null;
  createdAt!: Date;
  updatedAt!: Date;
  completedAt!: Date | null;

  static restore(props: Fields<Transfer>): Transfer {
    return Object.assign(new Transfer(), props);
  }

  static create(args: {
    merchantId: string;
    mode: Mode;
    recipientId: string;
    amount: number;
    fee: number;
    currency: string;
    reference: string;
    reason: string | null;
    idempotencyKey: string;
    requestHash: string;
    now: Date;
  }): Transfer {
    Money.ensureValidAmount(args.amount);
    if (args.fee < 0) throw new DomainError('Fee cannot be negative.');
    if (isBlank(args.reference) || args.reference.length > Transfer.MaxReferenceLength)
      throw new DomainError(`Reference must be between 1 and ${Transfer.MaxReferenceLength} characters.`);
    if (args.reason != null && args.reason.length > Transfer.MaxReasonLength)
      throw new DomainError(`Reason must be at most ${Transfer.MaxReasonLength} characters.`);

    return Transfer.restore({
      id: newId(args.now),
      merchantId: args.merchantId,
      mode: args.mode,
      recipientId: args.recipientId,
      amount: args.amount,
      fee: args.fee,
      currency: args.currency,
      reference: args.reference,
      reason: args.reason,
      status: 'Pending',
      idempotencyKey: args.idempotencyKey,
      requestHash: args.requestHash,
      processorReference: null,
      failureReason: null,
      createdAt: args.now,
      updatedAt: args.now,
      completedAt: null,
    });
  }

  /** Taken by a dispatcher. Committed before the bank is called, so no other dispatcher can send it. */
  markProcessing(now: Date): void {
    this.require('Pending');
    this.status = 'Processing';
    this.updatedAt = now;
  }

  markSucceeded(processorReference: string, now: Date): void {
    this.require('Processing');
    this.status = 'Succeeded';
    this.processorReference = processorReference;
    this.updatedAt = now;
    this.completedAt = now;
  }

  markFailed(processorReference: string | null, reason: string, now: Date): void {
    this.require('Processing');
    this.status = 'Failed';
    this.processorReference = processorReference;
    this.failureReason = truncate(reason, Transfer.MaxReasonLength);
    this.updatedAt = now;
    this.completedAt = now;
  }

  private require(expected: TransferStatus): void {
    if (this.status !== expected)
      throw new ConflictError('invalid_transfer_state', `A transfer that is ${this.status.toLowerCase()} cannot do that.`);
  }
}

/**
 * A bank account a merchant can pay out to. The account name is never supplied by the
 * merchant: it comes from the bank's own lookup when the recipient is created, so a payout
 * cannot be addressed to a mistyped or impersonated account holder.
 */
export class TransferRecipient {
  static readonly MaxNameLength = 200;

  id!: string;
  merchantId!: string;
  mode!: Mode;
  currency!: string;
  bankCode!: string;
  bankName!: string;
  accountNumber!: string;
  accountName!: string;
  createdAt!: Date;
  /** Removed recipients are kept so past transfers still say where money went. */
  deletedAt!: Date | null;

  static restore(props: Omit<Fields<TransferRecipient>, 'isActive'>): TransferRecipient {
    return Object.assign(new TransferRecipient(), props);
  }

  static create(args: {
    merchantId: string;
    mode: Mode;
    currency: string;
    bankCode: string;
    bankName: string;
    accountNumber: string;
    accountName: string;
    now: Date;
  }): TransferRecipient {
    Money.ensureValidCurrency(args.currency);
    if (!/^[0-9]{10}$/.test(args.accountNumber))
      throw new DomainError('Account number must be 10 digits.', 'invalid_account_number');
    if (isBlank(args.accountName) || args.accountName.length > TransferRecipient.MaxNameLength)
      throw new DomainError('The bank returned an invalid account name.');

    return TransferRecipient.restore({
      id: newId(args.now),
      merchantId: args.merchantId,
      mode: args.mode,
      currency: args.currency,
      bankCode: args.bankCode,
      bankName: args.bankName,
      accountNumber: args.accountNumber,
      accountName: args.accountName,
      createdAt: args.now,
      deletedAt: null,
    });
  }

  get isActive(): boolean {
    return this.deletedAt === null;
  }

  delete(now: Date): void {
    this.deletedAt ??= now;
  }
}
