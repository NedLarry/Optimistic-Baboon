import { ConflictError, DomainError, MINUTE, type Mode, NotFoundError, addMs, truncate } from '../domain/common.js';
import { Transfer, TransferRecipient, type TransferStatus } from '../domain/transfers.js';
import { EventTypes } from '../domain/webhooks.js';
import { type IdempotentResult, type TransferDto, recipientDto, transferDto } from './dtos.js';
import { requestFingerprint } from './fingerprint.js';
import type { LedgerService } from './ledger.js';
import type { Fees } from './options.js';
import { type PageRequest, normalizePage, paged } from './paging.js';
import {
  type Bank,
  type BankDirectory,
  type ChargeResult,
  ChargeResults,
  type Clock,
  type MerchantContext,
  type TransferRepository,
  UniqueConstraintError,
  type UnitOfWork,
} from './ports.js';
import type { EventPublisher } from './webhooks.js';

export interface CreateRecipientCommand {
  bankCode: string;
  accountNumber: string;
  currency?: string | undefined;
}

/**
 * Name the destination either by `recipientId` or by `bankCode` + `accountNumber`, in which
 * case a recipient is saved (or the matching saved one reused) automatically.
 */
export interface CreateTransferCommand {
  recipientId?: string | null | undefined;
  amount: number;
  reference: string;
  reason?: string | null | undefined;
  bankCode?: string | null | undefined;
  accountNumber?: string | null | undefined;
}

export class TransferService {
  constructor(
    private readonly transfers: TransferRepository,
    private readonly banks: BankDirectory,
    private readonly ledger: LedgerService,
    private readonly fees: Fees,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  async listBanks(currency: string, type: string | undefined): Promise<Bank[]> {
    const all = await this.banks.listBanks(currency);
    return type === undefined ? all : all.filter((b) => b.type.toLowerCase() === type.toLowerCase());
  }

  async resolveAccount(ctx: MerchantContext, bankCode: string, accountNumber: string) {
    const { bank, name } = await this.lookUp(ctx, 'NGN', bankCode, accountNumber);
    return { bankCode: bank.code, bankName: bank.name, accountNumber, accountName: name };
  }

  async createRecipient(ctx: MerchantContext, command: CreateRecipientCommand) {
    return recipientDto(await this.saveRecipient(ctx, command));
  }

  async listRecipients(ctx: MerchantContext) {
    return (await this.transfers.listRecipients(ctx.merchantId, ctx.mode)).map(recipientDto);
  }

  async deleteRecipient(ctx: MerchantContext, id: string): Promise<void> {
    const recipient = await this.requireRecipient(ctx, id);
    recipient.delete(this.clock.now());
    await this.transfers.updateRecipient(recipient);
  }

  /**
   * Reserves the amount plus fee from the available balance and queues the transfer. It is sent
   * asynchronously; the outcome arrives as a transfer.success or transfer.failed webhook, or by
   * polling.
   */
  async create(ctx: MerchantContext, idempotencyKey: string, command: CreateTransferCommand): Promise<IdempotentResult<TransferDto>> {
    const requestHash = requestFingerprint({
      recipientId: command.recipientId,
      amount: command.amount,
      reference: command.reference,
      reason: command.reason,
      bankCode: command.bankCode,
      accountNumber: command.accountNumber,
    });
    const existing = await this.transfers.getByIdempotencyKey(ctx.merchantId, ctx.mode, idempotencyKey);
    if (existing) return match(existing, requestHash);

    const recipient = await this.resolveDestination(ctx, command);
    const fee = this.fees.for(recipient.currency).transferFlat;

    try {
      const transfer = await this.uow.inTransaction(async () => {
        const created = Transfer.create({
          merchantId: ctx.merchantId,
          mode: ctx.mode,
          recipientId: recipient.id,
          amount: command.amount,
          fee,
          currency: recipient.currency,
          reference: command.reference,
          reason: command.reason ?? null,
          idempotencyKey,
          requestHash,
          now: this.clock.now(),
        });
        await this.transfers.add(created);

        // Reserved now, not when the bank confirms, so two transfers can't both spend the same
        // balance. Throws insufficient_balance under the account lock.
        await this.ledger.post('Payout', created.id, ctx.merchantId, ctx.mode, created.currency, [
          ['MerchantAvailable', -(created.amount + created.fee)],
          ['PayoutsInTransit', created.amount],
          ['PlatformFees', created.fee],
        ]);
        return created;
      });
      return { outcome: 'Created', value: transferDto(transfer) };
    } catch (error) {
      if (!(error instanceof UniqueConstraintError)) throw error;
      // Either a concurrent request with this idempotency key won, or the reference is taken.
      const raced = await this.transfers.getByIdempotencyKey(ctx.merchantId, ctx.mode, idempotencyKey);
      return raced ? match(raced, requestHash) : { outcome: 'ReferenceAlreadyUsed' };
    }
  }

  async get(ctx: MerchantContext, id: string): Promise<TransferDto> {
    const transfer = await this.transfers.get(ctx.merchantId, ctx.mode, id);
    if (!transfer) throw new NotFoundError(`Transfer '${id}' was not found.`);
    return transferDto(transfer);
  }

  async verify(ctx: MerchantContext, reference: string): Promise<TransferDto | null> {
    const transfer = await this.transfers.getByReference(ctx.merchantId, ctx.mode, reference);
    return transfer ? transferDto(transfer) : null;
  }

  async list(ctx: MerchantContext, status: TransferStatus | undefined, page: Partial<PageRequest>) {
    const p = normalizePage(page);
    const { items, total } = await this.transfers.list(ctx.merchantId, ctx.mode, status, p);
    return paged(items.map(transferDto), p, total);
  }

  private lookUp(ctx: MerchantContext, currency: string, bankCode: string, accountNumber: string) {
    return lookUpBankAccount(this.banks, ctx.mode, currency, bankCode, accountNumber);
  }

  private async resolveDestination(ctx: MerchantContext, command: CreateTransferCommand): Promise<TransferRecipient> {
    const byBankDetails = command.bankCode != null || command.accountNumber != null;
    if (command.recipientId != null) {
      if (byBankDetails) throw new DomainError('Give either a recipient id or bank details, not both.');
      return this.requireRecipient(ctx, command.recipientId);
    }

    if (!command.bankCode || !command.accountNumber)
      throw new DomainError('Give a recipient id, or both a bank code and an account number.');

    // Reuse the saved recipient for this account, or save one: the account name still comes
    // from the bank, never from the request.
    return (
      (await this.transfers.findActiveRecipient(ctx.merchantId, ctx.mode, command.bankCode, command.accountNumber)) ??
      (await this.saveRecipient(ctx, { bankCode: command.bankCode, accountNumber: command.accountNumber }))
    );
  }

  private async saveRecipient(ctx: MerchantContext, command: CreateRecipientCommand): Promise<TransferRecipient> {
    const currency = command.currency ?? 'NGN';
    this.fees.for(currency);
    const { bank, name } = await this.lookUp(ctx, currency, command.bankCode, command.accountNumber);
    const recipient = TransferRecipient.create({
      merchantId: ctx.merchantId,
      mode: ctx.mode,
      currency,
      bankCode: bank.code,
      bankName: bank.name,
      accountNumber: command.accountNumber,
      accountName: name,
      now: this.clock.now(),
    });
    await this.transfers.addRecipient(recipient);
    return recipient;
  }

  private async requireRecipient(ctx: MerchantContext, id: string): Promise<TransferRecipient> {
    const recipient = await this.transfers.getRecipient(ctx.merchantId, ctx.mode, id);
    if (!recipient?.isActive) throw new NotFoundError(`Recipient '${id}' was not found.`);
    return recipient;
  }
}

/**
 * The bank and the account holder's name, from the bank's own directory. Anything that sends
 * money to or takes money from an account names it this way, never by a name the merchant typed.
 */
export async function lookUpBankAccount(banks: BankDirectory, mode: Mode, currency: string, bankCode: string, accountNumber: string) {
  const bank = (await banks.listBanks(currency)).find((b) => b.code === bankCode);
  if (!bank) throw new DomainError(`Unknown bank code '${bankCode}'.`, 'unknown_bank');
  if (!/^[0-9]{10}$/.test(accountNumber)) throw new DomainError('Account number must be 10 digits.', 'invalid_account_number');

  const name = await banks.resolveAccountName(mode, bankCode, accountNumber);
  if (name == null) throw new DomainError('The bank has no account with that number.', 'account_not_found');
  return { bank, name };
}

const match = (existing: Transfer, requestHash: string): IdempotentResult<TransferDto> =>
  existing.requestHash === requestHash ? { outcome: 'Replayed', value: transferDto(existing) } : { outcome: 'IdempotencyKeyReused' };

/** The single place a Processing transfer gets its outcome, from the bank or an operator. */
export class TransferCompletion {
  constructor(
    private readonly transfers: TransferRepository,
    private readonly ledger: LedgerService,
    private readonly events: EventPublisher,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  complete(transferId: string, result: ChargeResult): Promise<Transfer> {
    return this.uow.inTransaction(async () => {
      const transfer = await this.transfers.lock(transferId);
      if (!transfer) throw new NotFoundError(`Transfer '${transferId}' was not found.`);
      if (transfer.status !== 'Processing') return transfer;

      const now = this.clock.now();
      if (result.outcome === 'Approved') {
        transfer.markSucceeded(result.processorReference, now);
        await this.transfers.update(transfer);
        await this.ledger.post('PayoutCompleted', transfer.id, transfer.merchantId, transfer.mode, transfer.currency, [
          ['PayoutsInTransit', -transfer.amount],
          ['ProcessorClearing', transfer.amount],
        ]);
      } else {
        transfer.markFailed(result.processorReference, result.declineMessage ?? 'The bank rejected the transfer.', now);
        await this.transfers.update(transfer);
        // The money never left: return it, and the fee, to the merchant.
        await this.ledger.post('PayoutReversed', transfer.id, transfer.merchantId, transfer.mode, transfer.currency, [
          ['PayoutsInTransit', -transfer.amount],
          ['PlatformFees', -transfer.fee],
          ['MerchantAvailable', transfer.amount + transfer.fee],
        ]);
      }

      await this.events.publish(
        transfer.merchantId,
        transfer.mode,
        result.outcome === 'Approved' ? EventTypes.TransferSuccess : EventTypes.TransferFailed,
        transferDto(transfer),
      );
      return transfer;
    });
  }
}

export interface ResolveTransferCommand {
  succeeded: boolean;
  note?: string | null | undefined;
}

export class AdminTransferService {
  constructor(
    private readonly transfers: TransferRepository,
    private readonly completion: TransferCompletion,
    private readonly clock: Clock,
  ) {}

  async listStuck(olderThanMinutes: number) {
    const stuck = await this.transfers.listProcessing(addMs(this.clock.now(), -olderThanMinutes * MINUTE), 200);
    return stuck.map((t) => ({
      id: t.id,
      merchantId: t.merchantId,
      mode: t.mode,
      reference: t.reference,
      amount: t.amount,
      currency: t.currency,
      processingSince: t.updatedAt,
    }));
  }

  /** Records the outcome confirmed with the bank out of band. */
  async resolve(transferId: string, command: ResolveTransferCommand): Promise<TransferDto> {
    const reference = truncate(`manual:${command.note ?? 'operator'}`, 100);
    const result = command.succeeded
      ? ChargeResults.approved(reference)
      : ChargeResults.declined(reference, 'bank_error', 'The transfer could not be completed.');

    const transfer = await this.completion.complete(transferId, result);
    if (transfer.processorReference !== reference)
      throw new ConflictError(
        'transfer_not_processing',
        `Only a transfer in Processing can be resolved; this one is ${transfer.status.toLowerCase()}.`,
      );
    return transferDto(transfer);
  }
}
