import { ConflictError, DomainError, HOUR, MINUTE, type Mode, NotFoundError, addMs, truncate } from '../domain/common.js';
import { DirectDebit, Mandate, type MandateStatus } from '../domain/direct-debits.js';
import { EventTypes } from '../domain/webhooks.js';
import { randomIntBelow } from './crypto.js';
import { type DirectDebitDto, type IdempotentResult, type MandateDto, directDebitDto, mandateDto } from './dtos.js';
import { requestFingerprint } from './fingerprint.js';
import type { LedgerService } from './ledger.js';
import type { DirectDebitOptions, Fees } from './options.js';
import { type PageRequest, normalizePage, paged } from './paging.js';
import {
  type BankDirectory,
  type ChargeResult,
  ChargeResults,
  type Clock,
  type DirectDebitFilter,
  type DirectDebitRepository,
  type MerchantContext,
  UniqueConstraintError,
  type UnitOfWork,
} from './ports.js';
import { lookUpBankAccount } from './transfers.js';
import type { EventPublisher } from './webhooks.js';

export interface CreateMandateCommand {
  bankCode: string;
  accountNumber: string;
  customerEmail: string;
  maxAmount: number;
  reference: string;
  startsAt?: Date | null | undefined;
  endsAt?: Date | null | undefined;
  description?: string | null | undefined;
  metadata?: Record<string, string> | null | undefined;
}

const CodeAllocationAttempts = 5;

/** A code the customer's bank can show them: "MDT" and twelve random digits. */
const newMandateCode = () => `MDT${String(randomIntBelow(0, 1_000_000_000_000)).padStart(12, '0')}`;

/**
 * A merchant's mandates: asking a customer to authorize debits from their bank account, and
 * withdrawing that authority. Authorizations themselves arrive from the bank network, through
 * `MandateNotifications`.
 */
export class MandateService {
  constructor(
    private readonly directDebits: DirectDebitRepository,
    private readonly banks: BankDirectory,
    private readonly notifications: MandateNotifications,
    private readonly events: EventPublisher,
    private readonly fees: Fees,
    private readonly options: DirectDebitOptions,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  /**
   * Creates a mandate awaiting the customer's authorization. The account name is looked up
   * from the bank. Idempotent by idempotency key; `reference` must be unique.
   */
  async create(ctx: MerchantContext, idempotencyKey: string, command: CreateMandateCommand): Promise<IdempotentResult<MandateDto>> {
    const requestHash = requestFingerprint({
      bankCode: command.bankCode,
      accountNumber: command.accountNumber,
      customerEmail: command.customerEmail,
      maxAmount: command.maxAmount,
      reference: command.reference,
      startsAt: command.startsAt?.toISOString(),
      endsAt: command.endsAt?.toISOString(),
      description: command.description,
      metadata: command.metadata,
    });
    const existing = await this.directDebits.getMandateByIdempotencyKey(ctx.merchantId, ctx.mode, idempotencyKey);
    if (existing) return matchMandate(existing, requestHash);

    const currency = this.options.currency;
    this.fees.for(currency);
    const { bank, name } = await lookUpBankAccount(this.banks, ctx.mode, currency, command.bankCode, command.accountNumber);

    const now = this.clock.now();
    for (let attempt = 0; attempt < CodeAllocationAttempts; attempt++) {
      const mandate = Mandate.create({
        merchantId: ctx.merchantId,
        mode: ctx.mode,
        code: newMandateCode(),
        reference: command.reference,
        idempotencyKey,
        requestHash,
        customerEmail: command.customerEmail,
        accountName: name,
        bankCode: bank.code,
        bankName: bank.name,
        accountNumber: command.accountNumber,
        currency,
        maxAmount: command.maxAmount,
        startsAt: command.startsAt ?? null,
        endsAt: command.endsAt ?? null,
        description: command.description ?? null,
        metadata: command.metadata ?? null,
        authorizationExpiresAt: addMs(now, this.options.authorizationWindowHours * HOUR),
        now,
      });

      try {
        await this.directDebits.addMandate(mandate);
        return { outcome: 'Created', value: mandateDto(mandate) };
      } catch (error) {
        if (!(error instanceof UniqueConstraintError)) throw error;
        // A concurrent request with this key won (answer as its retry), the reference is taken,
        // or — rarely — the random code collided, which is simply retried.
        const raced = await this.directDebits.getMandateByIdempotencyKey(ctx.merchantId, ctx.mode, idempotencyKey);
        if (raced) return matchMandate(raced, requestHash);
        if (await this.directDebits.getMandateByReference(ctx.merchantId, ctx.mode, command.reference))
          return { outcome: 'ReferenceAlreadyUsed' };
      }
    }
    throw new Error(`Could not allocate an unused mandate code in ${CodeAllocationAttempts} attempts.`);
  }

  async get(ctx: MerchantContext, id: string): Promise<MandateDto> {
    return mandateDto(await this.require(ctx, id));
  }

  async getByReference(ctx: MerchantContext, reference: string): Promise<MandateDto | null> {
    const mandate = await this.directDebits.getMandateByReference(ctx.merchantId, ctx.mode, reference);
    return mandate ? mandateDto(mandate) : null;
  }

  async list(ctx: MerchantContext, status: MandateStatus | undefined, page: Partial<PageRequest>) {
    const p = normalizePage(page);
    const { items, total } = await this.directDebits.listMandates(ctx.merchantId, ctx.mode, status, p);
    return paged(items.map(mandateDto), p, total);
  }

  /**
   * Withdraws the mandate: no new debits are accepted, and debits already queued are refused
   * when they come up for dispatch. Cancelling a cancelled mandate returns it unchanged.
   */
  async cancel(ctx: MerchantContext, id: string, reason: string | null): Promise<MandateDto> {
    const mandate = await this.uow.inTransaction(async () => {
      const mandate = await this.directDebits.lockMandate(id);
      if (!mandate || mandate.merchantId !== ctx.merchantId || mandate.mode !== ctx.mode) throw mandateNotFound(id);
      if (mandate.status === 'Cancelled') return mandate;

      const now = this.clock.now();
      if (mandate.hasAuthorizationExpired(now)) {
        // It had already lapsed; record that rather than a cancellation nobody needed.
        mandate.expire(now);
        await this.directDebits.updateMandate(mandate);
        return mandate;
      }

      mandate.cancel('merchant', reason, now);
      await this.directDebits.updateMandate(mandate);
      await this.events.publish(mandate.merchantId, mandate.mode, EventTypes.MandateCancelled, mandateDto(mandate));
      return mandate;
    });
    return mandateDto(mandate);
  }

  /** Test mode only: behaves as if the customer had approved (or declined) the mandate at their bank. */
  async simulateAuthorization(ctx: MerchantContext, id: string, approved: boolean): Promise<MandateDto> {
    if (ctx.mode !== 'Test') throw new DomainError('Mandate authorization can only be simulated in test mode.', 'test_mode_only');
    const mandate = await this.require(ctx, id);
    const result = await this.notifications.apply('Test', {
      mandateCode: mandate.code,
      event: approved ? 'Authorized' : 'Rejected',
      reason: approved ? null : 'The customer declined the mandate (simulated).',
    });
    return result.mandate;
  }

  private async require(ctx: MerchantContext, id: string): Promise<Mandate> {
    const mandate = await this.directDebits.getMandate(ctx.merchantId, ctx.mode, id);
    if (!mandate) throw mandateNotFound(id);
    return mandate;
  }
}

const matchMandate = (existing: Mandate, requestHash: string): IdempotentResult<MandateDto> =>
  existing.requestHash === requestHash ? { outcome: 'Replayed', value: mandateDto(existing) } : { outcome: 'IdempotencyKeyReused' };

const mandateNotFound = (id: string) => new NotFoundError(`Mandate '${id}' was not found.`);

/** What the bank network reports about a mandate. */
export type MandateEvent = 'Authorized' | 'Rejected' | 'Cancelled';
export const MandateEvents: readonly MandateEvent[] = ['Authorized', 'Rejected', 'Cancelled'];

export interface MandateNotification {
  mandateCode: string;
  event: MandateEvent;
  reason?: string | null | undefined;
}

export interface MandateNotificationResult {
  mandate: MandateDto;
  /** The mandate was already in the state this notification reports; nothing changed. */
  duplicate: boolean;
}

/**
 * The one entry point for what the bank network says about a mandate — the customer
 * authorizing it, declining it, or cancelling it at their bank — whether it comes from the
 * network integration (via the admin API) or from the test-mode simulator.
 */
export class MandateNotifications {
  constructor(
    private readonly directDebits: DirectDebitRepository,
    private readonly events: EventPublisher,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  /** Applies a notification once. A repeat of one already applied changes nothing and is answered as such. */
  async apply(mode: Mode, notification: MandateNotification): Promise<MandateNotificationResult> {
    const found = await this.directDebits.findMandateByCode(notification.mandateCode.trim());
    if (!found || found.mode !== mode) throw new NotFoundError(`No mandate has the code ${notification.mandateCode}.`);

    const outcome = await this.uow.inTransaction(async () => {
      const mandate = (await this.directDebits.lockMandate(found.id))!;
      if (alreadyApplied(mandate.status, notification.event)) return { mandate, duplicate: true, lapsed: false };

      const now = this.clock.now();
      if (notification.event === 'Authorized' && mandate.hasAuthorizationExpired(now)) {
        // Too late: record the expiry (committed), then refuse the authorization.
        mandate.expire(now);
        await this.directDebits.updateMandate(mandate);
        return { mandate, duplicate: false, lapsed: true };
      }

      const reason = notification.reason ?? null;
      switch (notification.event) {
        case 'Authorized':
          mandate.authorize(now);
          break;
        case 'Rejected':
          mandate.reject(reason, now);
          break;
        case 'Cancelled':
          mandate.cancel('customer', reason, now);
          break;
      }
      await this.directDebits.updateMandate(mandate);
      await this.events.publish(mandate.merchantId, mandate.mode, eventTypes[notification.event], mandateDto(mandate));
      return { mandate, duplicate: false, lapsed: false };
    });

    if (outcome.lapsed)
      throw new ConflictError('mandate_authorization_expired', 'The time allowed to authorize this mandate has passed.');
    return { mandate: mandateDto(outcome.mandate), duplicate: outcome.duplicate };
  }
}

const eventTypes: Record<MandateEvent, string> = {
  Authorized: EventTypes.MandateActive,
  Rejected: EventTypes.MandateRejected,
  Cancelled: EventTypes.MandateCancelled,
};

const alreadyApplied = (status: MandateStatus, event: MandateEvent): boolean =>
  (event === 'Authorized' && status === 'Active') ||
  (event === 'Rejected' && status === 'Rejected') ||
  (event === 'Cancelled' && status === 'Cancelled');

export interface CreateDirectDebitCommand {
  mandateId: string;
  amount: number;
  reference: string;
  narration?: string | null | undefined;
}

export class DirectDebitService {
  constructor(
    private readonly directDebits: DirectDebitRepository,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  /**
   * Queues a debit against an active mandate. It is sent to the customer's bank
   * asynchronously; the outcome arrives as a direct_debit.success or direct_debit.failed
   * webhook, or by polling. Idempotent by idempotency key; `reference` must be unique.
   */
  async create(ctx: MerchantContext, idempotencyKey: string, command: CreateDirectDebitCommand): Promise<IdempotentResult<DirectDebitDto>> {
    const requestHash = requestFingerprint({
      mandateId: command.mandateId,
      amount: command.amount,
      reference: command.reference,
      narration: command.narration,
    });
    const existing = await this.directDebits.getByIdempotencyKey(ctx.merchantId, ctx.mode, idempotencyKey);
    if (existing) return matchDebit(existing, requestHash);

    try {
      const debit = await this.uow.inTransaction(async () => {
        // Locked so that a cancellation committed a moment ago is seen, and one arriving now
        // waits until this debit is recorded (and is then refused at dispatch).
        const mandate = await this.directDebits.lockMandate(command.mandateId);
        if (!mandate || mandate.merchantId !== ctx.merchantId || mandate.mode !== ctx.mode) throw mandateNotFound(command.mandateId);

        const now = this.clock.now();
        mandate.ensureCanDebit(command.amount, now);
        const debit = DirectDebit.create({
          mandate,
          amount: command.amount,
          reference: command.reference,
          narration: command.narration ?? null,
          idempotencyKey,
          requestHash,
          now,
        });
        await this.directDebits.add(debit);
        return debit;
      });
      return { outcome: 'Created', value: directDebitDto(debit) };
    } catch (error) {
      if (!(error instanceof UniqueConstraintError)) throw error;
      // Either a concurrent request with this idempotency key won, or the reference is taken.
      const raced = await this.directDebits.getByIdempotencyKey(ctx.merchantId, ctx.mode, idempotencyKey);
      return raced ? matchDebit(raced, requestHash) : { outcome: 'ReferenceAlreadyUsed' };
    }
  }

  async get(ctx: MerchantContext, id: string): Promise<DirectDebitDto> {
    const debit = await this.directDebits.get(ctx.merchantId, ctx.mode, id);
    if (!debit) throw new NotFoundError(`Direct debit '${id}' was not found.`);
    return directDebitDto(debit);
  }

  /** Looks a debit up by your reference — only `status: Succeeded` means you were paid. */
  async verify(ctx: MerchantContext, reference: string): Promise<DirectDebitDto | null> {
    const debit = await this.directDebits.getByReference(ctx.merchantId, ctx.mode, reference);
    return debit ? directDebitDto(debit) : null;
  }

  async list(ctx: MerchantContext, filter: DirectDebitFilter, page: Partial<PageRequest>) {
    const p = normalizePage(page);
    const { items, total } = await this.directDebits.list(ctx.merchantId, ctx.mode, filter, p);
    return paged(items.map(directDebitDto), p, total);
  }
}

const matchDebit = (existing: DirectDebit, requestHash: string): IdempotentResult<DirectDebitDto> =>
  existing.requestHash === requestHash ? { outcome: 'Replayed', value: directDebitDto(existing) } : { outcome: 'IdempotencyKeyReused' };

/**
 * A debit refused before it reached the bank (its mandate was cancelled or lapsed after the
 * debit was queued). Nothing was sent, so there is no bank reference.
 */
export const refusedBeforeSending = (code: string, message: string): ChargeResult => ({
  outcome: 'Declined',
  processorReference: '',
  declineCode: code,
  declineMessage: message,
});

/**
 * The single place a Processing debit gets its outcome — from the bank's answer, a refusal at
 * dispatch, or an operator resolving an ambiguous one — so all of them get the same side effects.
 */
export class DirectDebitCompletion {
  constructor(
    private readonly directDebits: DirectDebitRepository,
    private readonly ledger: LedgerService,
    private readonly fees: Fees,
    private readonly events: EventPublisher,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  /** Applies `result` to a Processing debit. One that has already left Processing is returned unchanged. */
  complete(directDebitId: string, result: ChargeResult): Promise<DirectDebit> {
    return this.uow.inTransaction(async () => {
      const debit = await this.directDebits.lock(directDebitId);
      if (!debit) throw new NotFoundError(`Direct debit '${directDebitId}' was not found.`);
      if (debit.status !== 'Processing') return debit;

      const now = this.clock.now();
      const reference = result.processorReference === '' ? null : result.processorReference;
      if (result.outcome === 'Approved') {
        const fee = this.fees.directDebitFee(debit.amount, debit.currency);
        debit.markSucceeded(result.processorReference, fee, now);
        await this.directDebits.update(debit);

        // Same shape as a card charge: the money is with the bank, the merchant is owed it less
        // the fee, and it is pending until settlement. Committed with the status change.
        await this.ledger.post('DirectDebit', debit.id, debit.merchantId, debit.mode, debit.currency, [
          ['ProcessorClearing', -debit.amount],
          ['MerchantPending', debit.amount - fee],
          ['PlatformFees', fee],
        ]);
      } else {
        debit.markFailed(reference, result.declineCode ?? 'debit_failed', result.declineMessage ?? "The customer's bank declined the debit.", now);
        await this.directDebits.update(debit);
      }

      await this.events.publish(
        debit.merchantId,
        debit.mode,
        result.outcome === 'Approved' ? EventTypes.DirectDebitSuccess : EventTypes.DirectDebitFailed,
        directDebitDto(debit),
      );
      return debit;
    });
  }
}

export interface ResolveDirectDebitCommand {
  succeeded: boolean;
  failureCode?: string | null | undefined;
  note?: string | null | undefined;
}

/** Operator tools for debits whose outcome the bank never reported. */
export class AdminDirectDebitService {
  constructor(
    private readonly directDebits: DirectDebitRepository,
    private readonly completion: DirectDebitCompletion,
    private readonly clock: Clock,
  ) {}

  async listStuck(olderThanMinutes: number) {
    const stuck = await this.directDebits.listProcessing(addMs(this.clock.now(), -olderThanMinutes * MINUTE), 200);
    return stuck.map((d) => ({
      id: d.id,
      merchantId: d.merchantId,
      mode: d.mode,
      mandateId: d.mandateId,
      reference: d.reference,
      amount: d.amount,
      currency: d.currency,
      processingSince: d.updatedAt,
    }));
  }

  /** Records the outcome confirmed with the bank out of band. */
  async resolve(directDebitId: string, command: ResolveDirectDebitCommand): Promise<DirectDebitDto> {
    const reference = truncate(`manual:${command.note ?? 'operator'}`, 100);
    const result = command.succeeded
      ? ChargeResults.approved(reference)
      : ChargeResults.declined(reference, command.failureCode ?? 'bank_error', 'The debit could not be completed.');

    const debit = await this.completion.complete(directDebitId, result);
    if (debit.processorReference !== reference)
      throw new ConflictError(
        'direct_debit_not_processing',
        `Only a direct debit in Processing can be resolved; this one is ${debit.status.toLowerCase()}.`,
      );
    return directDebitDto(debit);
  }
}
