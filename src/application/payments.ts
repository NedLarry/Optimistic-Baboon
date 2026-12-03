import { ConflictError, DomainError, MINUTE, NotFoundError, addMs, truncate } from '../domain/common.js';
import { Payment, type PaymentStatus, isTerminal } from '../domain/payments.js';
import { EventTypes } from '../domain/webhooks.js';
import { CardDetails } from './card-details.js';
import { newSecureToken } from './crypto.js';
import { type IdempotentResult, type PaymentDto, paymentDto } from './dtos.js';
import { requestFingerprint } from './fingerprint.js';
import type { LedgerService } from './ledger.js';
import { type Fees, MaxExpiryMinutes, MinExpiryMinutes, type PaymentOptions } from './options.js';
import { type PageRequest, normalizePage, paged } from './paging.js';
import {
  type ChargeResult,
  ChargeResults,
  type Clock,
  type Logger,
  type MerchantContext,
  type MerchantRepository,
  type PaymentFilter,
  type PaymentProcessor,
  type PaymentRepository,
  UniqueConstraintError,
  type UnitOfWork,
} from './ports.js';
import type { EventPublisher } from './webhooks.js';

export interface CreatePaymentCommand {
  amount: number;
  currency: string;
  reference: string;
  description?: string | null | undefined;
  customerEmail: string;
  callbackUrl?: string | null | undefined;
  metadata?: Record<string, string> | null | undefined;
  expiresInMinutes?: number | null | undefined;
}

export class PaymentService {
  constructor(
    private readonly payments: PaymentRepository,
    private readonly options: PaymentOptions,
    private readonly fees: Fees,
    private readonly clock: Clock,
  ) {}

  /**
   * Creates a payment. Retrying with the same idempotency key and the same command returns the
   * original payment; reusing a key with a different command is refused.
   */
  async create(ctx: MerchantContext, idempotencyKey: string, command: CreatePaymentCommand): Promise<IdempotentResult<PaymentDto>> {
    const requestHash = requestFingerprint({
      amount: command.amount,
      currency: command.currency,
      reference: command.reference,
      description: command.description,
      customerEmail: command.customerEmail,
      callbackUrl: command.callbackUrl,
      metadata: command.metadata,
      expiresInMinutes: command.expiresInMinutes,
    });

    // Fast path: a plain retry of a request we have already processed.
    const existing = await this.payments.getByIdempotencyKey(ctx.merchantId, ctx.mode, idempotencyKey);
    if (existing) return this.match(existing, requestHash);

    const expiresInMinutes = command.expiresInMinutes ?? this.options.defaultExpiryMinutes;
    if (expiresInMinutes < MinExpiryMinutes || expiresInMinutes > MaxExpiryMinutes)
      throw new DomainError(`Expiry must be between ${MinExpiryMinutes} and ${MaxExpiryMinutes} minutes.`);

    const now = this.clock.now();
    const payment = Payment.create({
      merchantId: ctx.merchantId,
      mode: ctx.mode,
      idempotencyKey,
      requestHash,
      amount: command.amount,
      currency: command.currency,
      reference: command.reference,
      description: command.description ?? null,
      customerEmail: command.customerEmail,
      callbackUrl: command.callbackUrl ?? null,
      metadata: command.metadata ?? null,
      expiresAt: addMs(now, expiresInMinutes * MINUTE),
      checkoutToken: newSecureToken(),
      now,
    });

    // Only currencies with a fee schedule can be charged.
    this.fees.for(payment.currency);

    try {
      await this.payments.add(payment);
      return { outcome: 'Created', value: paymentDto(payment, this.options) };
    } catch (error) {
      if (!(error instanceof UniqueConstraintError)) throw error;
      // Either another request with the same key was inserted between the lookup and the
      // insert (answer as its retry), or the reference is taken.
      const raced = await this.payments.getByIdempotencyKey(ctx.merchantId, ctx.mode, idempotencyKey);
      return raced ? this.match(raced, requestHash) : { outcome: 'ReferenceAlreadyUsed' };
    }
  }

  async getById(ctx: MerchantContext, id: string): Promise<PaymentDto | null> {
    const payment = await this.payments.getById(ctx.merchantId, ctx.mode, id);
    return payment ? paymentDto(payment, this.options) : null;
  }

  /** Looks a payment up by the merchant's own reference — the call to make before fulfilling an order. */
  async verify(ctx: MerchantContext, reference: string): Promise<PaymentDto | null> {
    const payment = await this.payments.getByReference(ctx.merchantId, ctx.mode, reference);
    return payment ? paymentDto(payment, this.options) : null;
  }

  async list(ctx: MerchantContext, filter: PaymentFilter, page: Partial<PageRequest>) {
    const p = normalizePage(page);
    const { items, total } = await this.payments.list(ctx.merchantId, ctx.mode, filter, p);
    return paged(
      items.map((x) => paymentDto(x, this.options)),
      p,
      total,
    );
  }

  private match(existing: Payment, requestHash: string): IdempotentResult<PaymentDto> {
    return existing.requestHash === requestHash
      ? { outcome: 'Replayed', value: paymentDto(existing, this.options) }
      : { outcome: 'IdempotencyKeyReused' };
  }
}

/**
 * The single place a Processing payment receives its final outcome — from the processor's
 * answer at checkout or from an operator resolving an ambiguous charge. Keeping one path means
 * both get exactly the same side effects.
 */
export class PaymentCompletion {
  constructor(
    private readonly payments: PaymentRepository,
    private readonly uow: UnitOfWork,
    private readonly ledger: LedgerService,
    private readonly fees: Fees,
    private readonly events: EventPublisher,
    private readonly options: PaymentOptions,
    private readonly clock: Clock,
  ) {}

  /**
   * Applies `result` to a Processing payment. If the payment has already left Processing (a
   * concurrent completion won) it is returned unchanged.
   */
  complete(paymentId: string, result: ChargeResult): Promise<Payment> {
    return this.uow.inTransaction(async () => {
      // Lock first, then look at the status. Checking before locking lets two completions
      // both see Processing and both apply their side effects.
      const payment = await this.payments.lockById(paymentId);
      if (!payment) throw new NotFoundError(`Payment '${paymentId}' was not found.`);
      if (payment.status !== 'Processing') return payment;

      const now = this.clock.now();
      if (result.outcome === 'Approved') {
        const fee = this.fees.chargeFee(payment.amount, payment.currency);
        payment.markSucceeded(result.processorReference, fee, now);
        await this.payments.update(payment);

        // Committed in the same transaction as the status change: a payment is Succeeded if
        // and only if its money is in the ledger.
        await this.ledger.post('Charge', payment.id, payment.merchantId, payment.mode, payment.currency, [
          ['ProcessorClearing', -payment.amount],
          ['MerchantPending', payment.amount - fee],
          ['PlatformFees', fee],
        ]);
      } else {
        payment.markFailed(result.processorReference, result.declineCode ?? 'declined', result.declineMessage ?? 'The payment was declined.', now);
        await this.payments.update(payment);
      }

      await this.events.publish(
        payment.merchantId,
        payment.mode,
        result.outcome === 'Approved' ? EventTypes.ChargeSuccess : EventTypes.ChargeFailed,
        paymentDto(payment, this.options),
      );
      return payment;
    });
  }
}

export interface ResolvePaymentCommand {
  succeeded: boolean;
  failureCode?: string | null | undefined;
  note?: string | null | undefined;
}

/** Operator tools for charges whose outcome the processor never reported. */
export class AdminPaymentService {
  constructor(
    private readonly payments: PaymentRepository,
    private readonly completion: PaymentCompletion,
    private readonly options: PaymentOptions,
    private readonly clock: Clock,
  ) {}

  async listStuck(olderThanMinutes: number) {
    const stuck = await this.payments.listProcessing(addMs(this.clock.now(), -olderThanMinutes * MINUTE), 200);
    return stuck.map((p) => ({
      id: p.id,
      merchantId: p.merchantId,
      mode: p.mode,
      reference: p.reference,
      amount: p.amount,
      currency: p.currency,
      processingSince: p.updatedAt,
    }));
  }

  /** Records the outcome found by checking with the processor out of band. */
  async resolve(paymentId: string, command: ResolvePaymentCommand): Promise<PaymentDto> {
    const reference = truncate(`manual:${command.note ?? 'operator'}`, 100);
    const result = command.succeeded
      ? ChargeResults.approved(reference)
      : ChargeResults.declined(reference, command.failureCode ?? 'processor_error', 'The payment could not be completed.');

    const payment = await this.completion.complete(paymentId, result);
    if ((payment.status !== 'Succeeded' && payment.status !== 'Failed') || payment.processorReference !== reference)
      throw new ConflictError(
        'payment_not_processing',
        `Only a payment in Processing can be resolved; this one is ${payment.status.toLowerCase()}.`,
      );
    return paymentDto(payment, this.options);
  }
}

export interface CardInput {
  number?: string | null | undefined;
  expiryMonth: number;
  expiryYear: number;
  cvv?: string | null | undefined;
}

export interface CheckoutResultDto {
  status: string;
  message: string;
  redirectUrl: string | null;
}

/**
 * What the customer's browser can do with a checkout token: see the payment, pay it by card,
 * or cancel it. The token is the only credential, and it grants nothing else.
 */
export class CheckoutService {
  constructor(
    private readonly payments: PaymentRepository,
    private readonly merchants: MerchantRepository,
    private readonly processor: PaymentProcessor,
    private readonly completion: PaymentCompletion,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  async get(token: string) {
    const payment = await this.payments.getByCheckoutToken(token);
    if (!payment) throw notFound();
    const merchant = await this.merchants.getById(payment.merchantId);
    if (!merchant) throw notFound();

    // Shown as expired even before the sweep has written it, so the page never offers to take
    // money for a payment that can no longer accept it.
    const status: PaymentStatus = payment.hasExpired(this.clock.now()) ? 'Expired' : payment.status;

    return {
      reference: payment.reference,
      merchantName: merchant.name,
      amount: payment.amount,
      currency: payment.currency,
      description: payment.description,
      customerEmail: payment.customerEmail,
      status,
      testMode: payment.mode === 'Test',
      expiresAt: payment.expiresAt,
      failureMessage: payment.failureMessage,
      redirectUrl: isTerminal(status) ? redirectUrl(payment) : null,
    };
  }

  async payWithCard(token: string, input: CardInput): Promise<CheckoutResultDto> {
    // Validate before touching the payment, so a typo doesn't burn the attempt.
    const card = CardDetails.parse(input.number, input.expiryMonth, input.expiryYear, input.cvv, this.clock.now());

    // Claim the payment in its own committed transaction: once it says Processing, a second
    // submission (double click, second tab) is refused instead of charging twice.
    const claimed = await this.uow.inTransaction(async () => {
      const payment = await this.payments.lockByCheckoutToken(token);
      if (!payment) throw notFound();
      const now = this.clock.now();

      if (payment.hasExpired(now)) {
        payment.expire(now);
        await this.payments.update(payment);
        return payment;
      }

      if (payment.status !== 'Pending')
        throw new ConflictError('payment_not_payable', `This payment is ${payment.status.toLowerCase()} and cannot be paid.`);

      payment.markProcessing('card', card.brand, card.last4, now);
      await this.payments.update(payment);
      return payment;
    });

    if (claimed.status === 'Expired') throw new ConflictError('payment_expired', 'This payment has expired.');

    let result: ChargeResult;
    try {
      // The request's lifetime is not passed on: once the processor has the charge, the
      // customer closing the tab must not abandon our side of it.
      result = await this.processor.chargeCard({
        paymentId: claimed.id,
        mode: claimed.mode,
        amount: claimed.amount,
        currency: claimed.currency,
        card,
      });
    } catch (error) {
      // Ambiguous: the processor may have taken the money. Leave the payment in Processing
      // for reconciliation rather than guessing either way.
      this.logger.error({ err: error, paymentId: claimed.id }, 'Charge had no definitive result; left in Processing');
      return {
        status: 'Processing',
        message: "We're confirming your payment with your bank. You won't be charged twice.",
        redirectUrl: null,
      };
    }

    return toResult(await this.completion.complete(claimed.id, result));
  }

  async cancel(token: string): Promise<CheckoutResultDto> {
    const payment = await this.uow.inTransaction(async () => {
      const payment = await this.payments.lockByCheckoutToken(token);
      if (!payment) throw notFound();
      const now = this.clock.now();
      if (payment.hasExpired(now)) payment.expire(now);
      else payment.abandon(now);
      await this.payments.update(payment);
      return payment;
    });
    return toResult(payment);
  }
}

function toResult(payment: Payment): CheckoutResultDto {
  switch (payment.status) {
    case 'Succeeded':
      return { status: 'Succeeded', message: 'Payment successful.', redirectUrl: redirectUrl(payment) };
    case 'Failed':
      return { status: 'Failed', message: payment.failureMessage ?? 'The payment was declined.', redirectUrl: redirectUrl(payment) };
    case 'Abandoned':
      return { status: 'Abandoned', message: 'Payment cancelled.', redirectUrl: redirectUrl(payment) };
    case 'Expired':
      return { status: 'Expired', message: 'This payment has expired.', redirectUrl: redirectUrl(payment) };
    default:
      return { status: payment.status, message: 'Payment is being processed.', redirectUrl: null };
  }
}

/** The merchant's callback URL with `reference` appended, or null if they gave none. */
function redirectUrl(payment: Payment): string | null {
  if (payment.callbackUrl == null) return null;
  const url = new URL(payment.callbackUrl);
  const reference = `reference=${encodeURIComponent(payment.reference)}`;
  url.search = url.search.length > 1 ? `${url.search.slice(1)}&${reference}` : reference;
  return url.toString();
}

// The same answer for "no such token" and "no such merchant": a token either works or it doesn't.
const notFound = () => new NotFoundError('This checkout link is invalid.');
