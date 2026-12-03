import { ConflictError, DomainError, type Fields, Metadata, type Mode, Money, isBlank, newId, truncate } from './common.js';

/**
 * ```
 * Pending ──► Processing ──► Succeeded
 *    │             └───────► Failed
 *    ├──► Abandoned   (customer cancelled at checkout)
 *    └──► Expired     (not paid before expiresAt)
 * ```
 * Succeeded, Failed, Abandoned and Expired are terminal. A failed payment is not retried: the
 * merchant creates a new one, so each payment has exactly one outcome.
 */
export type PaymentStatus = 'Pending' | 'Processing' | 'Succeeded' | 'Failed' | 'Abandoned' | 'Expired';
export const PaymentStatuses: readonly PaymentStatus[] = ['Pending', 'Processing', 'Succeeded', 'Failed', 'Abandoned', 'Expired'];

export const isTerminal = (status: PaymentStatus): boolean =>
  status === 'Succeeded' || status === 'Failed' || status === 'Abandoned' || status === 'Expired';

const transitions: Record<PaymentStatus, readonly PaymentStatus[]> = {
  Pending: ['Processing', 'Abandoned', 'Expired'],
  Processing: ['Succeeded', 'Failed'],
  Succeeded: [],
  Failed: [],
  Abandoned: [],
  Expired: [],
};

export const canMoveTo = (from: PaymentStatus, to: PaymentStatus): boolean => transitions[from].includes(to);

/**
 * A request for a customer to pay a merchant. Amounts are held in the currency's minor unit
 * (e.g. kobo for NGN, cents for USD) to avoid floating-point rounding.
 */
export class Payment {
  static readonly MaxIdempotencyKeyLength = 255;
  static readonly MaxReferenceLength = 100;
  static readonly MaxDescriptionLength = 500;
  static readonly MaxEmailLength = 320;
  static readonly MaxUrlLength = 2048;
  static readonly MaxFailureMessageLength = 500;
  static readonly CheckoutTokenLength = 43;

  id!: string;
  merchantId!: string;
  mode!: Mode;
  /** Client-supplied key that makes creation idempotent. Unique per merchant and mode. */
  idempotencyKey!: string;
  /** SHA-256 fingerprint of the request that created this payment. */
  requestHash!: string;
  amount!: number;
  currency!: string;
  /** The merchant's own reference for this payment (e.g. an order id). Unique per merchant and mode. */
  reference!: string;
  description!: string | null;
  customerEmail!: string;
  /** Where checkout sends the customer afterwards, with `?reference=…` appended. */
  callbackUrl!: string | null;
  metadata!: Record<string, string> | null;
  status!: PaymentStatus;
  /**
   * Unguessable token in the hosted checkout URL. Holding it lets someone pay or cancel this
   * payment and nothing else, so it is safe to hand to the customer's browser.
   */
  checkoutToken!: string;
  channel!: string | null;
  /** Card network (visa, mastercard, verve). The card number itself is never stored. */
  cardBrand!: string | null;
  cardLast4!: string | null;
  /** The processor's own identifier for the charge, for reconciliation. */
  processorReference!: string | null;
  expiresAt!: Date;
  paidAt!: Date | null;
  /** Instantly's fee, fixed when the payment succeeds. */
  fee!: number | null;
  /** Total of this payment's pending and processed refunds. */
  amountRefunded!: number;
  /** The settlement that made this payment's funds available, once it has run. */
  settlementId!: string | null;
  /** Machine-readable reason for a failed payment, e.g. `card_declined`. */
  failureCode!: string | null;
  failureMessage!: string | null;
  createdAt!: Date;
  updatedAt!: Date;

  static restore(props: Omit<Fields<Payment>, 'netAmount' | 'refundableAmount'>): Payment {
    return Object.assign(new Payment(), props);
  }

  static create(args: {
    merchantId: string;
    mode: Mode;
    idempotencyKey: string;
    requestHash: string;
    amount: number;
    currency: string;
    reference: string;
    description: string | null;
    customerEmail: string;
    callbackUrl: string | null;
    metadata: Record<string, string> | null;
    expiresAt: Date;
    checkoutToken: string;
    now: Date;
  }): Payment {
    const { idempotencyKey, reference, description, customerEmail, callbackUrl, now } = args;
    if (isBlank(idempotencyKey) || idempotencyKey.length > Payment.MaxIdempotencyKeyLength)
      throw new DomainError(`Idempotency key must be between 1 and ${Payment.MaxIdempotencyKeyLength} characters.`);
    if (isBlank(args.requestHash)) throw new DomainError('Request hash is required.');

    Money.ensureValidAmount(args.amount);
    Money.ensureValidCurrency(args.currency);

    if (isBlank(reference) || reference.length > Payment.MaxReferenceLength)
      throw new DomainError(`Reference must be between 1 and ${Payment.MaxReferenceLength} characters.`);
    if (description != null && description.length > Payment.MaxDescriptionLength)
      throw new DomainError(`Description must be at most ${Payment.MaxDescriptionLength} characters.`);
    if (isBlank(customerEmail) || customerEmail.length > Payment.MaxEmailLength || !customerEmail.includes('@'))
      throw new DomainError('A valid customer email is required.');
    if (callbackUrl != null && !isHttpUrl(callbackUrl))
      throw new DomainError(`Callback URL must be an absolute http(s) URL of at most ${Payment.MaxUrlLength} characters.`);
    if (args.expiresAt <= now) throw new DomainError('Expiry must be in the future.');
    if (args.checkoutToken.length !== Payment.CheckoutTokenLength) throw new DomainError('Checkout token is malformed.');

    return Payment.restore({
      id: newId(now),
      merchantId: args.merchantId,
      mode: args.mode,
      idempotencyKey,
      requestHash: args.requestHash,
      amount: args.amount,
      currency: args.currency,
      reference,
      description,
      customerEmail: customerEmail.trim(),
      callbackUrl,
      metadata: Metadata.normalize(args.metadata),
      status: 'Pending',
      checkoutToken: args.checkoutToken,
      channel: null,
      cardBrand: null,
      cardLast4: null,
      processorReference: null,
      expiresAt: args.expiresAt,
      paidAt: null,
      fee: null,
      amountRefunded: 0,
      settlementId: null,
      failureCode: null,
      failureMessage: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  /** What the merchant receives: amount less fee. Null until the payment succeeds. */
  get netAmount(): number | null {
    return this.fee == null ? null : this.amount - this.fee;
  }

  get refundableAmount(): number {
    return this.status === 'Succeeded' ? this.amount - this.amountRefunded : 0;
  }

  hasExpired(now: Date): boolean {
    return this.status === 'Pending' && now >= this.expiresAt;
  }

  /** The customer has submitted card details and the charge is with the processor. */
  markProcessing(channel: string, cardBrand: string | null, cardLast4: string | null, now: Date): void {
    if (this.hasExpired(now)) throw new ConflictError('payment_expired', 'This payment has expired.');
    if (cardLast4 != null && cardLast4.length !== 4)
      throw new DomainError('Only the last four digits of a card may be recorded.');

    this.moveTo('Processing', now);
    this.channel = channel;
    this.cardBrand = cardBrand;
    this.cardLast4 = cardLast4;
  }

  markSucceeded(processorReference: string | null, fee: number, now: Date): void {
    if (fee < 0 || fee > this.amount) throw new DomainError('Fee must be between zero and the payment amount.');
    this.moveTo('Succeeded', now);
    this.processorReference = processorReference;
    this.fee = fee;
    this.paidAt = now;
  }

  /** Earmarks part of the payment for a refund. Must be called with the payment row locked. */
  reserveRefund(amount: number, now: Date): void {
    if (this.status !== 'Succeeded')
      throw new ConflictError('payment_not_refundable', 'Only a succeeded payment can be refunded.');
    if (amount <= 0) throw new DomainError('Refund amount must be greater than zero.');
    if (amount > this.refundableAmount)
      throw new ConflictError('refund_exceeds_payment', `Only ${this.refundableAmount} of this payment can still be refunded.`);

    this.amountRefunded += amount;
    this.updatedAt = now;
  }

  /** Returns a failed refund's amount to what can be refunded. */
  releaseRefund(amount: number, now: Date): void {
    if (amount <= 0 || amount > this.amountRefunded)
      throw new DomainError('Cannot release more than was reserved for refunds.');
    this.amountRefunded -= amount;
    this.updatedAt = now;
  }

  markSettled(settlementId: string, now: Date): void {
    if (this.status !== 'Succeeded' || this.settlementId != null)
      throw new ConflictError('payment_not_settleable', 'Only an unsettled, succeeded payment can be settled.');
    this.settlementId = settlementId;
    this.updatedAt = now;
  }

  markFailed(processorReference: string | null, failureCode: string, failureMessage: string, now: Date): void {
    this.moveTo('Failed', now);
    this.processorReference = processorReference;
    this.failureCode = failureCode;
    this.failureMessage = truncate(failureMessage, Payment.MaxFailureMessageLength);
  }

  abandon(now: Date): void {
    this.moveTo('Abandoned', now);
  }

  expire(now: Date): void {
    this.moveTo('Expired', now);
  }

  private moveTo(next: PaymentStatus, now: Date): void {
    if (!canMoveTo(this.status, next))
      throw new ConflictError(
        'invalid_payment_state',
        `A payment that is ${this.status.toLowerCase()} cannot become ${next.toLowerCase()}.`,
      );
    this.status = next;
    this.updatedAt = now;
  }
}

function isHttpUrl(value: string): boolean {
  if (value.length > Payment.MaxUrlLength) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}
