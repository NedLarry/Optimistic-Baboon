import { randomUUID } from 'node:crypto';
import { MINUTE, addMs } from '../domain/common.js';
import { Settlement } from '../domain/ledger.js';
import type { WebhookDelivery } from '../domain/webhooks.js';
import { createAttempt } from '../domain/webhooks.js';
import { WebhookSignature } from './crypto.js';
import { type DirectDebitCompletion, refusedBeforeSending } from './direct-debits.js';
import type { LedgerService } from './ledger.js';
import type { SettlementOptions, WebhookOptions } from './options.js';
import {
  type ChargeResult,
  type Clock,
  type DirectDebitProcessor,
  type DirectDebitRepository,
  type LedgerRepository,
  type Logger,
  type PaymentRepository,
  type PayoutProcessor,
  type RecurringJob,
  type SettlementGroup,
  type TransferRepository,
  type UnitOfWork,
  type VirtualAccountRepository,
  type WebhookRepository,
  type WebhookSender,
  sendSucceeded,
} from './ports.js';
import type { TransferCompletion } from './transfers.js';

/** Moves unpaid payments past their expiry to Expired. */
export class ExpirePaymentsJob implements RecurringJob {
  readonly name = 'ExpirePaymentsJob';
  private static readonly BatchSize = 500;

  constructor(
    private readonly payments: PaymentRepository,
    private readonly clock: Clock,
  ) {}

  async runOnce(): Promise<number> {
    let total = 0;
    let expired: number;
    do {
      expired = await this.payments.expireDue(this.clock.now(), ExpirePaymentsJob.BatchSize);
      total += expired;
    } while (expired === ExpirePaymentsJob.BatchSize);
    return total;
  }
}

/**
 * Moves each merchant's collected funds — succeeded card payments, virtual-account credits and
 * direct debits alike — from pending to available once the settlement delay has passed, one
 * settlement per merchant, mode and currency.
 */
export class SettleBalancesJob implements RecurringJob {
  readonly name = 'SettleBalancesJob';
  private static readonly GroupsPerPass = 100;
  private static readonly ItemsPerSettlement = 1_000;

  constructor(
    private readonly payments: PaymentRepository,
    private readonly virtualAccounts: VirtualAccountRepository,
    private readonly directDebits: DirectDebitRepository,
    private readonly ledgerRepository: LedgerRepository,
    private readonly ledger: LedgerService,
    private readonly uow: UnitOfWork,
    private readonly options: SettlementOptions,
    private readonly clock: Clock,
  ) {}

  async runOnce(): Promise<number> {
    const cutoff = addMs(this.clock.now(), -this.options.delayMinutes * MINUTE);
    const groups = new Map<string, SettlementGroup>();
    for (const g of [
      ...(await this.payments.findSettlementGroups(cutoff, SettleBalancesJob.GroupsPerPass)),
      ...(await this.virtualAccounts.findSettlementGroups(cutoff, SettleBalancesJob.GroupsPerPass)),
      ...(await this.directDebits.findSettlementGroups(cutoff, SettleBalancesJob.GroupsPerPass)),
    ])
      groups.set(`${g.merchantId}|${g.mode}|${g.currency}`, g);

    let settled = 0;
    for (const group of groups.values()) {
      settled += await this.uow.inTransaction(async () => {
        // SKIP LOCKED: an item another worker instance is settling right now is left to it,
        // instead of this pass blocking behind it.
        const paymentBatch = await this.payments.claimSettleable(group, cutoff, SettleBalancesJob.ItemsPerSettlement);
        const creditBatch = await this.virtualAccounts.claimSettleableCredits(group, cutoff, SettleBalancesJob.ItemsPerSettlement);
        const debitBatch = await this.directDebits.claimSettleable(group, cutoff, SettleBalancesJob.ItemsPerSettlement);
        if (paymentBatch.length === 0 && creditBatch.length === 0 && debitBatch.length === 0) return 0;

        const accounts = await this.ledger.lockMerchantAccounts(group.merchantId, group.mode, group.currency);
        const pending = accounts.MerchantPending.balance;

        // Refunds may already have drawn on these funds while they were pending, so settle
        // what is actually there rather than what was originally earned.
        const earned =
          paymentBatch.reduce((s, p) => s + (p.netAmount ?? 0), 0) +
          creditBatch.reduce((s, c) => s + c.netAmount, 0) +
          debitBatch.reduce((s, d) => s + (d.netAmount ?? 0), 0);
        const amount = Math.min(earned, pending);

        const now = this.clock.now();
        const settlement = Settlement.create(
          group.merchantId,
          group.mode,
          group.currency,
          amount,
          { payments: paymentBatch.length, credits: creditBatch.length, debits: debitBatch.length },
          now,
        );
        await this.ledgerRepository.addSettlement(settlement);

        // A batch whose funds were entirely refunded settles for zero: the items are still
        // marked settled, but there is no money to move.
        if (amount > 0)
          await this.ledger.post('Settlement', settlement.id, group.merchantId, group.mode, group.currency, [
            ['MerchantPending', -amount],
            ['MerchantAvailable', amount],
          ]);

        for (const payment of paymentBatch) {
          payment.markSettled(settlement.id, now);
          await this.payments.update(payment);
        }
        for (const credit of creditBatch) {
          credit.markSettled(settlement.id);
          await this.virtualAccounts.updateCredit(credit);
        }
        for (const debit of debitBatch) {
          debit.markSettled(settlement.id, now);
          await this.directDebits.update(debit);
        }

        return paymentBatch.length + creditBatch.length + debitBatch.length;
      });
    }
    return settled;
  }
}

/**
 * Sends due webhook deliveries. Each pass leases a batch in its own committed transaction,
 * makes the requests with no transaction open, then records each outcome. A worker that dies
 * mid-pass loses its lease and the deliveries are retried — so delivery is at-least-once,
 * never at-most-once.
 */
export class DeliverWebhooksJob implements RecurringJob {
  readonly name = 'DeliverWebhooksJob';

  constructor(
    private readonly webhooks: WebhookRepository,
    private readonly sender: WebhookSender,
    private readonly uow: UnitOfWork,
    private readonly options: WebhookOptions,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  async runOnce(): Promise<number> {
    const leaseToken = randomUUID();
    const now = this.clock.now();
    // Long enough for every request in the batch to time out in turn.
    const leaseExpiresAt = addMs(now, (this.options.timeoutSeconds + 5) * Math.max(1, this.options.batchSize) * 1000);

    const leased = await this.uow.inTransaction(() => this.webhooks.leaseDue(now, this.options.batchSize, leaseToken, leaseExpiresAt));

    for (const { id: deliveryId, eventId, endpointId, attemptCount } of leased) {
      const endpoint = await this.webhooks.getEndpointById(endpointId);
      const event = await this.webhooks.getEventById(eventId);
      if (!endpoint || !event) {
        await this.record(deliveryId, leaseToken, (d) => d.abandon('Endpoint removed', this.clock.now()));
        continue;
      }

      const attemptNumber = attemptCount + 1;
      const startedAt = this.clock.now();
      const headers = {
        [WebhookSignature.header]: WebhookSignature.headerValue(
          endpoint.signingSecrets(startedAt),
          Math.floor(startedAt.getTime() / 1000),
          event.payload,
        ),
        'Instantly-Event-Id': event.id,
        'Instantly-Event-Type': event.type,
        'Instantly-Delivery-Attempt': String(attemptNumber),
      };

      const result = await this.sender.send(endpoint.url, event.payload, headers);
      const succeeded = sendSucceeded(result);
      const error = succeeded ? null : (result.error ?? `HTTP ${result.statusCode}`);

      await this.record(
        deliveryId,
        leaseToken,
        (d) => d.recordAttempt(succeeded, result.statusCode, error, succeeded ? null : this.options.retryDelayAfter(attemptNumber), this.clock.now()),
        createAttempt({
          deliveryId,
          attemptNumber,
          url: endpoint.url,
          startedAt,
          durationMs: result.durationMs,
          statusCode: result.statusCode,
          error: result.error,
          responseBody: result.responseBody,
        }),
      );

      if (!succeeded) this.logger.warn({ eventId, attemptNumber, endpointId, error }, 'Webhook attempt failed');
    }

    return leased.length;
  }

  private record(deliveryId: string, leaseToken: string, apply: (d: WebhookDelivery) => void, attempt?: ReturnType<typeof createAttempt>) {
    return this.uow.inTransaction(async () => {
      const delivery = await this.webhooks.lockDelivery(deliveryId);
      // If the lease ran out and another worker took the delivery over, its result wins.
      if (!delivery?.isLeasedBy(leaseToken)) return false;

      apply(delivery);
      await this.webhooks.updateDelivery(delivery);
      if (attempt) await this.webhooks.addAttempt(attempt);
      return true;
    });
  }
}

/**
 * Sends queued transfers to the bank. Claim first, dispatch second: the batch is flipped to
 * Processing in its own committed transaction before any money is sent, so a second poll (or
 * a second instance) can never pick the same transfer up and send it again.
 */
export class DispatchTransfersJob implements RecurringJob {
  readonly name = 'DispatchTransfersJob';
  private static readonly BatchSize = 20;

  constructor(
    private readonly transfers: TransferRepository,
    private readonly payouts: PayoutProcessor,
    private readonly completion: TransferCompletion,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  async runOnce(): Promise<number> {
    const claimed = await this.uow.inTransaction(async () => {
      const batch = await this.transfers.claimPending(DispatchTransfersJob.BatchSize);
      const now = this.clock.now();
      for (const transfer of batch) {
        transfer.markProcessing(now);
        await this.transfers.update(transfer);
      }
      return batch;
    });

    for (const transfer of claimed) {
      const recipient = await this.transfers.findRecipient(transfer.recipientId);
      if (!recipient) {
        // Impossible by construction (recipients are soft-deleted). Nothing safe to send to.
        this.logger.error({ transferId: transfer.id }, 'Transfer has no recipient; left in Processing for reconciliation');
        continue;
      }

      let result: ChargeResult;
      try {
        result = await this.payouts.send({
          transferId: transfer.id,
          mode: transfer.mode,
          amount: transfer.amount,
          currency: transfer.currency,
          bankCode: recipient.bankCode,
          accountNumber: recipient.accountNumber,
          accountName: recipient.accountName,
          reference: transfer.reference,
        });
      } catch (error) {
        // Ambiguous: the bank may have paid. Refunding now could pay the merchant twice;
        // sending again could pay the recipient twice. Leave it for a human.
        this.logger.error({ err: error, transferId: transfer.id }, 'Transfer dispatch had no definitive result; left in Processing for reconciliation');
        continue;
      }

      try {
        await this.completion.complete(transfer.id, result);
      } catch (error) {
        // The bank answered but we could not record it. Keep going: the rest of the batch has
        // been claimed and must still be sent.
        this.logger.error({ err: error, transferId: transfer.id, outcome: result.outcome }, 'Transfer outcome could not be recorded; left in Processing');
      }
    }

    return claimed.length;
  }
}

/** Moves mandates the customer never authorized, once their window has passed, to Expired. */
export class ExpireMandatesJob implements RecurringJob {
  readonly name = 'ExpireMandatesJob';
  private static readonly BatchSize = 500;

  constructor(
    private readonly directDebits: DirectDebitRepository,
    private readonly clock: Clock,
  ) {}

  async runOnce(): Promise<number> {
    let total = 0;
    let expired: number;
    do {
      expired = await this.directDebits.expireDueMandates(this.clock.now(), ExpireMandatesJob.BatchSize);
      total += expired;
    } while (expired === ExpireMandatesJob.BatchSize);
    return total;
  }
}

/**
 * Sends queued direct debits to the customers' banks. Claim first, dispatch second, exactly
 * like payouts: the batch is flipped to Processing in its own committed transaction before any
 * bank is asked for money, so no debit is ever sent twice.
 */
export class DispatchDirectDebitsJob implements RecurringJob {
  readonly name = 'DispatchDirectDebitsJob';
  private static readonly BatchSize = 20;

  constructor(
    private readonly directDebits: DirectDebitRepository,
    private readonly processor: DirectDebitProcessor,
    private readonly completion: DirectDebitCompletion,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  async runOnce(): Promise<number> {
    const claimed = await this.uow.inTransaction(async () => {
      const batch = await this.directDebits.claimPending(DispatchDirectDebitsJob.BatchSize);
      const now = this.clock.now();
      for (const debit of batch) {
        debit.markProcessing(now);
        await this.directDebits.update(debit);
      }
      return batch;
    });

    for (const debit of claimed) {
      const mandate = await this.directDebits.findMandate(debit.mandateId);

      // The mandate may have been cancelled, or reached its end date, since the debit was
      // queued. The customer's bank would refuse it anyway; refusing it here sends nothing.
      const refusal = mandate
        ? mandate.debitRefusal(debit.amount, this.clock.now())
        : { code: 'mandate_not_active', message: 'The mandate no longer exists.' };

      let result: ChargeResult;
      if (refusal) result = refusedBeforeSending(refusal.code, refusal.message);
      else
        try {
          result = await this.processor.debit({
            directDebitId: debit.id,
            mode: debit.mode,
            amount: debit.amount,
            currency: debit.currency,
            mandateCode: mandate!.code,
            bankCode: mandate!.bankCode,
            accountNumber: mandate!.accountNumber,
            accountName: mandate!.accountName,
            reference: debit.reference,
            narration: debit.narration,
          });
        } catch (error) {
          // Ambiguous: the customer may have been debited. Failing it now could lead the
          // merchant to debit again; sending again could take the money twice. Leave it for a human.
          this.logger.error({ err: error, directDebitId: debit.id }, 'Direct debit had no definitive result; left in Processing for reconciliation');
          continue;
        }

      try {
        await this.completion.complete(debit.id, result);
      } catch (error) {
        // The bank answered but we could not record it. Keep going: the rest of the batch has
        // been claimed and must still be sent.
        this.logger.error({ err: error, directDebitId: debit.id, outcome: result.outcome }, 'Direct debit outcome could not be recorded; left in Processing');
      }
    }

    return claimed.length;
  }
}
