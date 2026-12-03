import { ConflictError, DomainError, type Fields, Metadata, type Mode, Money, isBlank, looksLikeEmail, newId, truncate } from './common.js';

/**
 * ```
 * Pending ──► Active ──► Cancelled   (by the merchant, or by the customer at their bank)
 *    ├──► Rejected   (the customer declined at their bank)
 *    ├──► Expired    (not authorized before authorizationExpiresAt)
 *    └──► Cancelled  (withdrawn by the merchant before the customer answered)
 * ```
 * Rejected, Expired and Cancelled are terminal: a customer who changes their mind gets a new
 * mandate, so each mandate's authorization means exactly one thing.
 */
export type MandateStatus = 'Pending' | 'Active' | 'Rejected' | 'Expired' | 'Cancelled';
export const MandateStatuses: readonly MandateStatus[] = ['Pending', 'Active', 'Rejected', 'Expired', 'Cancelled'];

/** Who cancelled a mandate: the merchant through the API, or the customer through their bank. */
export type MandateCanceller = 'merchant' | 'customer';

/**
 * A customer's standing instruction to their bank to let a merchant debit their account: up to
 * `maxAmount` per debit, between `startsAt` and `endsAt`. Nothing can be debited until the
 * customer has authorized it with their bank, and the account name always comes from the
 * bank's own lookup, never from the merchant.
 */
export class Mandate {
  static readonly MaxReferenceLength = 100;
  static readonly MaxDescriptionLength = 200;
  static readonly MaxReasonLength = 200;
  static readonly MaxEmailLength = 320;
  static readonly MaxNameLength = 200;
  static readonly MaxIdempotencyKeyLength = 255;

  id!: string;
  merchantId!: string;
  mode!: Mode;
  /**
   * The code the customer's bank shows them when asking them to approve. Unique across the
   * platform: the bank network reports authorizations and cancellations by it.
   */
  code!: string;
  /** The merchant's own reference (e.g. a subscription id). Unique per merchant and mode. */
  reference!: string;
  idempotencyKey!: string;
  requestHash!: string;
  customerEmail!: string;
  /** The account holder's name, from the bank. */
  accountName!: string;
  bankCode!: string;
  bankName!: string;
  accountNumber!: string;
  currency!: string;
  /** The most a single debit may take. */
  maxAmount!: number;
  startsAt!: Date;
  /** Null: until cancelled. */
  endsAt!: Date | null;
  /** Shown to the customer when they authorize, e.g. "Gym membership". */
  description!: string | null;
  metadata!: Record<string, string> | null;
  status!: MandateStatus;
  /** Why it was rejected or cancelled, when known. */
  statusReason!: string | null;
  authorizationExpiresAt!: Date;
  authorizedAt!: Date | null;
  cancelledAt!: Date | null;
  cancelledBy!: MandateCanceller | null;
  createdAt!: Date;
  updatedAt!: Date;

  static restore(props: Fields<Mandate>): Mandate {
    return Object.assign(new Mandate(), props);
  }

  static create(args: {
    merchantId: string;
    mode: Mode;
    code: string;
    reference: string;
    idempotencyKey: string;
    requestHash: string;
    customerEmail: string;
    accountName: string;
    bankCode: string;
    bankName: string;
    accountNumber: string;
    currency: string;
    maxAmount: number;
    startsAt: Date | null;
    endsAt: Date | null;
    description: string | null;
    metadata: Record<string, string> | null;
    authorizationExpiresAt: Date;
    now: Date;
  }): Mandate {
    const { reference, customerEmail, description, now } = args;
    if (isBlank(args.idempotencyKey) || args.idempotencyKey.length > Mandate.MaxIdempotencyKeyLength)
      throw new DomainError(`Idempotency key must be between 1 and ${Mandate.MaxIdempotencyKeyLength} characters.`);
    if (isBlank(args.requestHash)) throw new DomainError('Request hash is required.');
    if (isBlank(reference) || reference.length > Mandate.MaxReferenceLength)
      throw new DomainError(`Reference must be between 1 and ${Mandate.MaxReferenceLength} characters.`);
    if (isBlank(customerEmail) || customerEmail.length > Mandate.MaxEmailLength || !looksLikeEmail(customerEmail.trim()))
      throw new DomainError('A valid customer email is required.');
    if (description != null && description.length > Mandate.MaxDescriptionLength)
      throw new DomainError(`Description must be at most ${Mandate.MaxDescriptionLength} characters.`);
    if (!/^[0-9]{10}$/.test(args.accountNumber)) throw new DomainError('Account number must be 10 digits.', 'invalid_account_number');
    if (isBlank(args.accountName) || args.accountName.length > Mandate.MaxNameLength)
      throw new DomainError('The bank returned an invalid account name.');
    if (isBlank(args.code)) throw new DomainError('Mandate code is required.');
    Money.ensureValidAmount(args.maxAmount, 'Maximum amount');
    Money.ensureValidCurrency(args.currency);

    const startsAt = args.startsAt ?? now;
    if (args.endsAt != null && (args.endsAt <= startsAt || args.endsAt <= now))
      throw new DomainError('The end date must be in the future and after the start date.', 'invalid_mandate_period');
    if (args.authorizationExpiresAt <= now) throw new DomainError('The authorization window must end in the future.');

    return Mandate.restore({
      id: newId(now),
      merchantId: args.merchantId,
      mode: args.mode,
      code: args.code,
      reference,
      idempotencyKey: args.idempotencyKey,
      requestHash: args.requestHash,
      customerEmail: customerEmail.trim(),
      accountName: args.accountName,
      bankCode: args.bankCode,
      bankName: args.bankName,
      accountNumber: args.accountNumber,
      currency: args.currency,
      maxAmount: args.maxAmount,
      startsAt,
      endsAt: args.endsAt,
      description,
      metadata: Metadata.normalize(args.metadata),
      status: 'Pending',
      statusReason: null,
      authorizationExpiresAt: args.authorizationExpiresAt,
      authorizedAt: null,
      cancelledAt: null,
      cancelledBy: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  /** Pending past its authorization window, whether or not the sweep has written it yet. */
  hasAuthorizationExpired(now: Date): boolean {
    return this.status === 'Pending' && now >= this.authorizationExpiresAt;
  }

  /** The customer approved the mandate with their bank. */
  authorize(now: Date): void {
    if (this.hasAuthorizationExpired(now))
      throw new ConflictError('mandate_authorization_expired', 'The time allowed to authorize this mandate has passed.');
    this.require(['Pending'], 'be authorized');
    this.status = 'Active';
    this.authorizedAt = now;
    this.updatedAt = now;
  }

  /** The customer declined the mandate at their bank. */
  reject(reason: string | null, now: Date): void {
    this.require(['Pending'], 'be rejected');
    this.status = 'Rejected';
    this.statusReason = reason == null ? null : truncate(reason, Mandate.MaxReasonLength);
    this.updatedAt = now;
  }

  expire(now: Date): void {
    this.require(['Pending'], 'expire');
    this.status = 'Expired';
    this.updatedAt = now;
  }

  /** Stops any further debits. Debits already accepted are refused when they come up for dispatch. */
  cancel(by: MandateCanceller, reason: string | null, now: Date): void {
    this.require(['Pending', 'Active'], 'be cancelled');
    this.status = 'Cancelled';
    this.cancelledBy = by;
    this.cancelledAt = now;
    this.statusReason = reason == null ? null : truncate(reason, Mandate.MaxReasonLength);
    this.updatedAt = now;
  }

  /**
   * Why this mandate cannot be debited for `amount` right now, or null if it can. A reason
   * rather than an exception, so the dispatcher can turn it into a failed debit.
   */
  debitRefusal(amount: number, now: Date): { code: string; message: string } | null {
    if (this.status !== 'Active')
      return { code: 'mandate_not_active', message: `This mandate is ${this.status.toLowerCase()} and cannot be debited.` };
    if (now < this.startsAt) return { code: 'mandate_not_started', message: 'This mandate does not allow debits before its start date.' };
    if (this.endsAt != null && now >= this.endsAt) return { code: 'mandate_ended', message: 'This mandate has passed its end date.' };
    if (amount > this.maxAmount)
      return { code: 'amount_exceeds_mandate', message: `This mandate allows at most ${this.maxAmount} per debit.` };
    return null;
  }

  /** Must be called with the mandate row locked, so a cancellation cannot slip in between. */
  ensureCanDebit(amount: number, now: Date): void {
    const refusal = this.debitRefusal(amount, now);
    if (refusal) throw new ConflictError(refusal.code, refusal.message);
  }

  private require(allowed: readonly MandateStatus[], action: string): void {
    if (!allowed.includes(this.status))
      throw new ConflictError('invalid_mandate_state', `A mandate that is ${this.status.toLowerCase()} cannot ${action}.`);
  }
}

/**
 * ```
 * Pending ──► Processing ──► Succeeded
 *                  └───────► Failed
 * ```
 * A debit is claimed as Processing before it is sent and stays there if the bank's answer is
 * ambiguous: it is never sent twice, and never failed on a guess (the customer may have paid).
 */
export type DirectDebitStatus = 'Pending' | 'Processing' | 'Succeeded' | 'Failed';
export const DirectDebitStatuses: readonly DirectDebitStatus[] = ['Pending', 'Processing', 'Succeeded', 'Failed'];

/** One collection from a customer's bank account under an active mandate. */
export class DirectDebit {
  static readonly MaxReferenceLength = 100;
  static readonly MaxNarrationLength = 100;
  static readonly MaxFailureMessageLength = 500;
  static readonly MaxIdempotencyKeyLength = 255;

  id!: string;
  merchantId!: string;
  mode!: Mode;
  mandateId!: string;
  amount!: number;
  /** Instantly's fee, fixed when the debit succeeds. */
  fee!: number | null;
  currency!: string;
  /** The merchant's own reference (e.g. an invoice id). Unique per merchant and mode. */
  reference!: string;
  /** What the customer's bank statement shows. */
  narration!: string | null;
  status!: DirectDebitStatus;
  idempotencyKey!: string;
  requestHash!: string;
  processorReference!: string | null;
  failureCode!: string | null;
  failureMessage!: string | null;
  /** The settlement that made this debit's funds available, once it has run. */
  settlementId!: string | null;
  createdAt!: Date;
  updatedAt!: Date;
  completedAt!: Date | null;

  static restore(props: Omit<Fields<DirectDebit>, 'netAmount'>): DirectDebit {
    return Object.assign(new DirectDebit(), props);
  }

  static create(args: {
    mandate: Mandate;
    amount: number;
    reference: string;
    narration: string | null;
    idempotencyKey: string;
    requestHash: string;
    now: Date;
  }): DirectDebit {
    const { reference, narration } = args;
    Money.ensureValidAmount(args.amount);
    if (isBlank(args.idempotencyKey) || args.idempotencyKey.length > DirectDebit.MaxIdempotencyKeyLength)
      throw new DomainError(`Idempotency key must be between 1 and ${DirectDebit.MaxIdempotencyKeyLength} characters.`);
    if (isBlank(reference) || reference.length > DirectDebit.MaxReferenceLength)
      throw new DomainError(`Reference must be between 1 and ${DirectDebit.MaxReferenceLength} characters.`);
    if (narration != null && narration.length > DirectDebit.MaxNarrationLength)
      throw new DomainError(`Narration must be at most ${DirectDebit.MaxNarrationLength} characters.`);

    return DirectDebit.restore({
      id: newId(args.now),
      merchantId: args.mandate.merchantId,
      mode: args.mandate.mode,
      mandateId: args.mandate.id,
      amount: args.amount,
      fee: null,
      currency: args.mandate.currency,
      reference,
      narration,
      status: 'Pending',
      idempotencyKey: args.idempotencyKey,
      requestHash: args.requestHash,
      processorReference: null,
      failureCode: null,
      failureMessage: null,
      settlementId: null,
      createdAt: args.now,
      updatedAt: args.now,
      completedAt: null,
    });
  }

  /** What the merchant receives: amount less fee. Null until the debit succeeds. */
  get netAmount(): number | null {
    return this.fee == null ? null : this.amount - this.fee;
  }

  /** Taken by a dispatcher. Committed before the bank is called, so no other dispatcher can send it. */
  markProcessing(now: Date): void {
    this.require('Pending');
    this.status = 'Processing';
    this.updatedAt = now;
  }

  markSucceeded(processorReference: string, fee: number, now: Date): void {
    this.require('Processing');
    if (fee < 0 || fee > this.amount) throw new DomainError('Fee must be between zero and the debit amount.');
    this.status = 'Succeeded';
    this.processorReference = processorReference;
    this.fee = fee;
    this.updatedAt = now;
    this.completedAt = now;
  }

  markFailed(processorReference: string | null, failureCode: string, failureMessage: string, now: Date): void {
    this.require('Processing');
    this.status = 'Failed';
    this.processorReference = processorReference;
    this.failureCode = failureCode;
    this.failureMessage = truncate(failureMessage, DirectDebit.MaxFailureMessageLength);
    this.updatedAt = now;
    this.completedAt = now;
  }

  markSettled(settlementId: string, now: Date): void {
    if (this.status !== 'Succeeded' || this.settlementId != null)
      throw new ConflictError('direct_debit_not_settleable', 'Only an unsettled, succeeded debit can be settled.');
    this.settlementId = settlementId;
    this.updatedAt = now;
  }

  private require(expected: DirectDebitStatus): void {
    if (this.status !== expected)
      throw new ConflictError('invalid_direct_debit_state', `A direct debit that is ${this.status.toLowerCase()} cannot do that.`);
  }
}
