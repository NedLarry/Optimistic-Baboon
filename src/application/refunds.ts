import { ConflictError, MINUTE, NotFoundError, addMs, truncate } from '../domain/common.js';
import { Refund } from '../domain/refunds.js';
import { EventTypes } from '../domain/webhooks.js';
import { type IdempotentResult, type RefundDto, refundDto } from './dtos.js';
import { requestFingerprint } from './fingerprint.js';
import type { LedgerService } from './ledger.js';
import { type PageRequest, normalizePage, paged } from './paging.js';
import {
  type ChargeResult,
  ChargeResults,
  type Clock,
  type Logger,
  type MerchantContext,
  type PaymentProcessor,
  type PaymentRepository,
  type RefundRepository,
  UniqueConstraintError,
  type UnitOfWork,
} from './ports.js';
import type { EventPublisher } from './webhooks.js';

/** `amount` omitted refunds whatever is still refundable. */
export interface CreateRefundCommand {
  paymentId: string;
  amount?: number | null | undefined;
  reason?: string | null | undefined;
}

export class RefundService {
  constructor(
    private readonly refunds: RefundRepository,
    private readonly payments: PaymentRepository,
    private readonly ledger: LedgerService,
    private readonly processor: PaymentProcessor,
    private readonly completion: RefundCompletion,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  /**
   * Refunds a succeeded payment, in full or in part. The money is taken from the pending balance
   * first, then the available balance. Idempotent by idempotency key, like payment creation.
   */
  async create(ctx: MerchantContext, idempotencyKey: string, command: CreateRefundCommand): Promise<IdempotentResult<RefundDto>> {
    const requestHash = requestFingerprint({ paymentId: command.paymentId, amount: command.amount, reason: command.reason });
    const existing = await this.refunds.getByIdempotencyKey(ctx.merchantId, ctx.mode, idempotencyKey);
    if (existing) return match(existing, requestHash);

    let refund: Refund;
    let cardLast4: string | null;
    try {
      ({ refund, cardLast4 } = await this.uow.inTransaction(async () => {
        // Locking the payment serialises refunds of it, so two concurrent partial refunds
        // cannot both pass the "not more than was charged" check.
        const payment = await this.payments.lockById(command.paymentId);
        if (!payment || payment.merchantId !== ctx.merchantId || payment.mode !== ctx.mode)
          throw new NotFoundError(`Payment '${command.paymentId}' was not found.`);

        if (payment.status === 'Succeeded' && payment.refundableAmount === 0)
          throw new ConflictError('payment_fully_refunded', 'This payment has already been fully refunded.');

        const amount = command.amount ?? payment.refundableAmount;
        const now = this.clock.now();
        payment.reserveRefund(amount, now);

        // Refunds draw on funds not yet settled first, then on the available balance.
        const accounts = await this.ledger.lockMerchantAccounts(ctx.merchantId, ctx.mode, payment.currency);
        const fromPending = Math.min(amount, accounts.MerchantPending.balance);
        const fromAvailable = amount - fromPending;

        const created = Refund.create({
          merchantId: ctx.merchantId,
          mode: ctx.mode,
          paymentId: payment.id,
          amount,
          currency: payment.currency,
          reason: command.reason ?? null,
          idempotencyKey,
          requestHash,
          fromPending,
          fromAvailable,
          now,
        });

        await this.payments.update(payment);
        await this.refunds.add(created);
        await this.ledger.post('Refund', created.id, ctx.merchantId, ctx.mode, payment.currency, [
          ['MerchantPending', -fromPending],
          ['MerchantAvailable', -fromAvailable],
          ['RefundsInTransit', amount],
        ]);

        return { refund: created, cardLast4: payment.cardLast4 };
      }));
    } catch (error) {
      if (!(error instanceof UniqueConstraintError)) throw error;
      // A concurrent request with the same key committed first; answer as its retry.
      const raced = await this.refunds.getByIdempotencyKey(ctx.merchantId, ctx.mode, idempotencyKey);
      if (!raced) throw new Error('Refund insert was rejected as a duplicate, but no refund has the key.', { cause: error });
      return match(raced, requestHash);
    }

    let result: ChargeResult;
    try {
      result = await this.processor.refund({
        refundId: refund.id,
        paymentId: refund.paymentId,
        mode: refund.mode,
        amount: refund.amount,
        currency: refund.currency,
        cardLast4,
      });
    } catch (error) {
      // Ambiguous: the money may already be on its way back. Leave it Pending for reconciliation.
      this.logger.error({ err: error, refundId: refund.id }, 'Refund had no definitive result from the processor; left Pending');
      return { outcome: 'Created', value: refundDto(refund) };
    }

    return { outcome: 'Created', value: refundDto(await this.completion.complete(refund.id, result)) };
  }

  async get(ctx: MerchantContext, id: string): Promise<RefundDto> {
    const refund = await this.refunds.getById(ctx.merchantId, ctx.mode, id);
    if (!refund) throw new NotFoundError(`Refund '${id}' was not found.`);
    return refundDto(refund);
  }

  async list(ctx: MerchantContext, paymentId: string | undefined, page: Partial<PageRequest>) {
    const p = normalizePage(page);
    const { items, total } = await this.refunds.list(ctx.merchantId, ctx.mode, paymentId, p);
    return paged(items.map(refundDto), p, total);
  }
}

const match = (existing: Refund, requestHash: string): IdempotentResult<RefundDto> =>
  existing.requestHash === requestHash ? { outcome: 'Replayed', value: refundDto(existing) } : { outcome: 'IdempotencyKeyReused' };

/** The single place a pending refund gets its outcome, from the processor or an operator. */
export class RefundCompletion {
  constructor(
    private readonly refunds: RefundRepository,
    private readonly payments: PaymentRepository,
    private readonly ledger: LedgerService,
    private readonly events: EventPublisher,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  complete(refundId: string, result: ChargeResult): Promise<Refund> {
    return this.uow.inTransaction(async () => {
      // Lock order everywhere is payment → refund → ledger accounts, so the refund's payment
      // is found with an unlocked read first. (It never changes.)
      const unlocked = await this.refunds.find(refundId);
      if (!unlocked) throw new NotFoundError(`Refund '${refundId}' was not found.`);
      const payment = await this.payments.lockById(unlocked.paymentId);
      if (!payment) throw new Error(`Refund ${refundId} has no payment.`);
      const refund = (await this.refunds.lockById(refundId))!;

      if (refund.status !== 'Pending') return refund;

      const now = this.clock.now();
      if (result.outcome === 'Approved') {
        refund.markProcessed(result.processorReference, now);
        await this.refunds.update(refund);
        await this.ledger.post('RefundCompleted', refund.id, refund.merchantId, refund.mode, refund.currency, [
          ['RefundsInTransit', -refund.amount],
          ['ProcessorClearing', refund.amount],
        ]);
      } else {
        refund.markFailed(result.processorReference, result.declineMessage ?? 'The refund was declined.', now);
        payment.releaseRefund(refund.amount, now);
        await this.refunds.update(refund);
        await this.payments.update(payment);

        // Give the money back where it came from — unless the payment has settled since, in
        // which case nothing would ever move it out of pending again.
        const toPending = payment.settlementId == null ? refund.fromPending : 0;
        await this.ledger.post('RefundReversed', refund.id, refund.merchantId, refund.mode, refund.currency, [
          ['RefundsInTransit', -refund.amount],
          ['MerchantPending', toPending],
          ['MerchantAvailable', refund.amount - toPending],
        ]);
      }

      await this.events.publish(
        refund.merchantId,
        refund.mode,
        result.outcome === 'Approved' ? EventTypes.RefundProcessed : EventTypes.RefundFailed,
        refundDto(refund),
      );
      return refund;
    });
  }
}

export interface ResolveRefundCommand {
  succeeded: boolean;
  note?: string | null | undefined;
}

export class AdminRefundService {
  constructor(
    private readonly refunds: RefundRepository,
    private readonly completion: RefundCompletion,
    private readonly clock: Clock,
  ) {}

  async listStuck(olderThanMinutes: number) {
    const stuck = await this.refunds.listPending(addMs(this.clock.now(), -olderThanMinutes * MINUTE), 200);
    return stuck.map((r) => ({
      id: r.id,
      merchantId: r.merchantId,
      mode: r.mode,
      paymentId: r.paymentId,
      amount: r.amount,
      currency: r.currency,
      createdAt: r.createdAt,
    }));
  }

  async resolve(refundId: string, command: ResolveRefundCommand): Promise<RefundDto> {
    const reference = truncate(`manual:${command.note ?? 'operator'}`, 100);
    const result = command.succeeded
      ? ChargeResults.approved(reference)
      : ChargeResults.declined(reference, 'processor_error', 'The refund could not be completed.');

    const refund = await this.completion.complete(refundId, result);
    if (refund.processorReference !== reference)
      throw new ConflictError('refund_not_pending', `This refund is already ${refund.status.toLowerCase()}.`);
    return refundDto(refund);
  }
}
