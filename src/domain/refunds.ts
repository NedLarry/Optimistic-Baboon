import { ConflictError, DomainError, type Fields, type Mode, Money, newId, truncate } from './common.js';

/**
 * `Pending`: taken from the merchant's balance and sent to the processor; outcome not yet known.
 * `Processed`: the processor returned the money to the customer.
 * `Failed`: the processor refused; the money went back to the merchant.
 */
export type RefundStatus = 'Pending' | 'Processed' | 'Failed';

/**
 * Money returned to the customer for a succeeded payment, in full or in part. The total of a
 * payment's pending and processed refunds can never exceed what was charged.
 */
export class Refund {
  static readonly MaxReasonLength = 500;

  id!: string;
  merchantId!: string;
  mode!: Mode;
  paymentId!: string;
  amount!: number;
  currency!: string;
  reason!: string | null;
  status!: RefundStatus;
  idempotencyKey!: string;
  requestHash!: string;
  /** How much of `amount` came out of the merchant's pending balance (the rest from available). */
  fromPending!: number;
  fromAvailable!: number;
  processorReference!: string | null;
  failureReason!: string | null;
  createdAt!: Date;
  updatedAt!: Date;
  completedAt!: Date | null;

  static restore(props: Fields<Refund>): Refund {
    return Object.assign(new Refund(), props);
  }

  static create(args: {
    merchantId: string;
    mode: Mode;
    paymentId: string;
    amount: number;
    currency: string;
    reason: string | null;
    idempotencyKey: string;
    requestHash: string;
    fromPending: number;
    fromAvailable: number;
    now: Date;
  }): Refund {
    Money.ensureValidAmount(args.amount, 'Refund amount');
    if (args.fromPending < 0 || args.fromAvailable < 0 || args.fromPending + args.fromAvailable !== args.amount)
      throw new DomainError("A refund's funding must add up to its amount.");
    if (args.reason != null && args.reason.length > Refund.MaxReasonLength)
      throw new DomainError(`Reason must be at most ${Refund.MaxReasonLength} characters.`);

    return Refund.restore({
      id: newId(args.now),
      merchantId: args.merchantId,
      mode: args.mode,
      paymentId: args.paymentId,
      amount: args.amount,
      currency: args.currency,
      reason: args.reason,
      status: 'Pending',
      idempotencyKey: args.idempotencyKey,
      requestHash: args.requestHash,
      fromPending: args.fromPending,
      fromAvailable: args.fromAvailable,
      processorReference: null,
      failureReason: null,
      createdAt: args.now,
      updatedAt: args.now,
      completedAt: null,
    });
  }

  markProcessed(processorReference: string, now: Date): void {
    this.ensurePending();
    this.status = 'Processed';
    this.processorReference = processorReference;
    this.updatedAt = now;
    this.completedAt = now;
  }

  markFailed(processorReference: string | null, reason: string, now: Date): void {
    this.ensurePending();
    this.status = 'Failed';
    this.processorReference = processorReference;
    this.failureReason = truncate(reason, Refund.MaxReasonLength);
    this.updatedAt = now;
    this.completedAt = now;
  }

  private ensurePending(): void {
    if (this.status !== 'Pending')
      throw new ConflictError('refund_not_pending', `This refund is already ${this.status.toLowerCase()}.`);
  }
}
