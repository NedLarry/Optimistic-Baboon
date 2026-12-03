import { ConflictError, DomainError, type Mode, NotFoundError } from '../domain/common.js';
import { Nuban, VirtualAccount, VirtualAccountCredit, type VirtualAccountStatus } from '../domain/virtual-accounts.js';
import { EventTypes } from '../domain/webhooks.js';
import { randomIntBelow } from './crypto.js';
import { type VirtualAccountCreditDto, virtualAccountCreditDto, virtualAccountDto } from './dtos.js';
import type { LedgerService } from './ledger.js';
import type { Fees, VirtualAccountOptions } from './options.js';
import { type PageRequest, normalizePage, paged } from './paging.js';
import { type Clock, type MerchantContext, type MerchantRepository, UniqueConstraintError, type UnitOfWork, type VirtualAccountRepository } from './ports.js';
import type { EventPublisher } from './webhooks.js';

export interface CreateVirtualAccountCommand {
  accountReference: string;
  customerName: string;
  customerEmail?: string | null | undefined;
  metadata?: Record<string, string> | null | undefined;
}

export type CreateVirtualAccountResult =
  | { outcome: 'Created'; account: ReturnType<typeof virtualAccountDto> }
  /** An account already exists for this reference with the same customer; it is returned. */
  | { outcome: 'Existing'; account: ReturnType<typeof virtualAccountDto> }
  /** An account already exists for this reference with different customer details. */
  | { outcome: 'ReferenceInUse' };

/** A bank transfer arriving on a virtual account, as the bank network reports it. */
export interface InboundTransfer {
  accountNumber: string;
  amount: number;
  sessionId: string;
  senderName?: string | null | undefined;
  senderAccountNumber?: string | null | undefined;
  senderBankName?: string | null | undefined;
  narration?: string | null | undefined;
}

export interface ReceiveResult {
  credit: VirtualAccountCreditDto;
  duplicate: boolean;
}

/** Test-mode stand-in for a customer sending a bank transfer. */
export interface SimulateCreditCommand {
  amount: number;
  senderName?: string | null | undefined;
  senderAccountNumber?: string | null | undefined;
  senderBankName?: string | null | undefined;
  narration?: string | null | undefined;
  sessionId?: string | null | undefined;
}

/**
 * Records bank transfers arriving on virtual accounts: the one entry point for that money,
 * whether the bank network's notification comes from the partner bank (via the admin API) or
 * from the test-mode simulator.
 */
export class VirtualAccountCredits {
  constructor(
    private readonly accounts: VirtualAccountRepository,
    private readonly ledger: LedgerService,
    private readonly events: EventPublisher,
    private readonly fees: Fees,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  /**
   * Credits the transfer once. A repeat notification for the same session id returns the
   * original credit with `duplicate` set and moves no money.
   */
  async receive(mode: Mode, transfer: InboundTransfer): Promise<ReceiveResult> {
    const account = await this.accounts.findByAccountNumber(transfer.accountNumber);
    if (!account || account.mode !== mode) throw new NotFoundError(`No virtual account has the number ${transfer.accountNumber}.`);

    const duplicate = await this.duplicate(mode, account, transfer);
    if (duplicate) return duplicate;

    account.ensureCanReceive();

    try {
      const credit = await this.uow.inTransaction(async () => {
        const fee = this.fees.virtualAccountFee(transfer.amount, account.currency);
        const credit = VirtualAccountCredit.create({
          account,
          amount: transfer.amount,
          fee,
          sessionId: transfer.sessionId,
          senderName: transfer.senderName ?? null,
          senderAccountNumber: transfer.senderAccountNumber ?? null,
          senderBankName: transfer.senderBankName ?? null,
          narration: transfer.narration ?? null,
          now: this.clock.now(),
        });
        await this.accounts.addCredit(credit);

        // Same shape as a card charge: the money is with the bank, the merchant is owed it
        // less the fee, and it is pending until settlement.
        await this.ledger.post('VirtualAccountCredit', credit.id, account.merchantId, mode, account.currency, [
          ['ProcessorClearing', -credit.amount],
          ['MerchantPending', credit.netAmount],
          ['PlatformFees', credit.fee],
        ]);

        await this.events.publish(account.merchantId, mode, EventTypes.VirtualAccountCredited, virtualAccountCreditDto(credit, account));
        return credit;
      });

      return { credit: virtualAccountCreditDto(credit, account), duplicate: false };
    } catch (error) {
      if (!(error instanceof UniqueConstraintError)) throw error;
      // The same notification arrived twice at once and the other one won.
      const raced = await this.duplicate(mode, account, transfer);
      if (!raced) throw new Error('A credit insert was rejected as a duplicate, but no credit has its session id.', { cause: error });
      return raced;
    }
  }

  private async duplicate(mode: Mode, account: VirtualAccount, transfer: InboundTransfer): Promise<ReceiveResult | null> {
    const existing = await this.accounts.getCreditBySessionId(mode, transfer.sessionId.trim());
    if (!existing) return null;

    // A session id names one transfer. The same id for a different amount or account is not a
    // retry; it is something to investigate, and it must not move money.
    if (existing.virtualAccountId !== account.id || existing.amount !== transfer.amount)
      throw new ConflictError('session_id_reused', `Session id ${transfer.sessionId} was already used for a different transfer.`);

    return { credit: virtualAccountCreditDto(existing, account), duplicate: true };
  }
}

const AllocationAttempts = 5;

export class VirtualAccountService {
  constructor(
    private readonly accounts: VirtualAccountRepository,
    private readonly merchants: MerchantRepository,
    private readonly credits: VirtualAccountCredits,
    private readonly options: VirtualAccountOptions,
    private readonly fees: Fees,
    private readonly clock: Clock,
  ) {}

  /**
   * Issues a dedicated account number for one of the merchant's customers. Calling it again
   * with the same `accountReference` returns the account already issued.
   */
  async create(ctx: MerchantContext, command: CreateVirtualAccountCommand): Promise<CreateVirtualAccountResult> {
    this.fees.for(this.options.currency);

    const reference = command.accountReference?.trim() ?? '';
    const existing = await this.accounts.getByReference(ctx.merchantId, ctx.mode, reference);
    if (existing) return match(existing, command);

    const owner = await this.merchants.getById(ctx.merchantId);
    if (!owner) throw new NotFoundError('Merchant not found.');

    for (let attempt = 0; attempt < AllocationAttempts; attempt++) {
      // Random rather than sequential, so account numbers reveal nothing about how many
      // customers a merchant has. A collision is rare and simply retried.
      const serial = String(randomIntBelow(0, 1_000_000_000)).padStart(9, '0');
      const account = VirtualAccount.create({
        merchantId: ctx.merchantId,
        mode: ctx.mode,
        accountReference: reference,
        customerName: command.customerName,
        customerEmail: command.customerEmail ?? null,
        merchantName: owner.name,
        accountNumber: Nuban.create(this.options.bankCode, serial),
        bankCode: this.options.bankCode,
        bankName: this.options.bankName,
        currency: this.options.currency,
        metadata: command.metadata ?? null,
        now: this.clock.now(),
      });

      try {
        await this.accounts.add(account);
        return { outcome: 'Created', account: virtualAccountDto(account) };
      } catch (error) {
        if (!(error instanceof UniqueConstraintError)) throw error;
        // Either a concurrent request created this reference first, or the number was taken;
        // the first is answered, the second retried.
        const raced = await this.accounts.getByReference(ctx.merchantId, ctx.mode, reference);
        if (raced) return match(raced, command);
      }
    }

    throw new Error(`Could not allocate an unused account number in ${AllocationAttempts} attempts.`);
  }

  async get(ctx: MerchantContext, id: string) {
    return virtualAccountDto(await this.require(ctx, id));
  }

  async getByReference(ctx: MerchantContext, accountReference: string) {
    const account = await this.accounts.getByReference(ctx.merchantId, ctx.mode, accountReference);
    return account ? virtualAccountDto(account) : null;
  }

  async list(ctx: MerchantContext, status: VirtualAccountStatus | undefined, page: Partial<PageRequest>) {
    const p = normalizePage(page);
    const { items, total } = await this.accounts.list(ctx.merchantId, ctx.mode, status, p);
    return paged(items.map(virtualAccountDto), p, total);
  }

  async deactivate(ctx: MerchantContext, id: string) {
    const account = await this.require(ctx, id);
    account.deactivate(this.clock.now());
    await this.accounts.update(account);
    return virtualAccountDto(account);
  }

  async reactivate(ctx: MerchantContext, id: string) {
    const account = await this.require(ctx, id);
    account.reactivate(this.clock.now());
    await this.accounts.update(account);
    return virtualAccountDto(account);
  }

  async getCredit(ctx: MerchantContext, id: string) {
    const found = await this.accounts.getCredit(ctx.merchantId, ctx.mode, id);
    if (!found) throw new NotFoundError(`Credit '${id}' was not found.`);
    return virtualAccountCreditDto(found.credit, found.account);
  }

  async listCredits(ctx: MerchantContext, virtualAccountId: string | undefined, page: Partial<PageRequest>) {
    const p = normalizePage(page);
    const { items, total } = await this.accounts.listCredits(ctx.merchantId, ctx.mode, virtualAccountId, p);
    return paged(
      items.map((i) => virtualAccountCreditDto(i.credit, i.account)),
      p,
      total,
    );
  }

  /** Test mode only: behaves as if the customer had sent a bank transfer to the account. */
  async simulateCredit(ctx: MerchantContext, id: string, command: SimulateCreditCommand): Promise<ReceiveResult> {
    if (ctx.mode !== 'Test') throw new DomainError('Credits can only be simulated in test mode.', 'test_mode_only');

    const account = await this.require(ctx, id);
    const sessionId =
      command.sessionId == null || command.sessionId.trim() === ''
        ? `SIM${compactTimestamp(this.clock.now())}${String(randomIntBelow(0, 1_000_000_000)).padStart(9, '0')}`
        : command.sessionId;

    return this.credits.receive('Test', {
      accountNumber: account.accountNumber,
      amount: command.amount,
      sessionId,
      senderName: command.senderName ?? 'TEST SENDER',
      senderAccountNumber: command.senderAccountNumber ?? '0123456789',
      senderBankName: command.senderBankName ?? 'Test Bank',
      narration: command.narration ?? null,
    });
  }

  private async require(ctx: MerchantContext, id: string): Promise<VirtualAccount> {
    const account = await this.accounts.get(ctx.merchantId, ctx.mode, id);
    if (!account) throw new NotFoundError(`Virtual account '${id}' was not found.`);
    return account;
  }
}

const match = (existing: VirtualAccount, command: CreateVirtualAccountCommand): CreateVirtualAccountResult =>
  existing.customerName === command.customerName?.trim() &&
  (existing.customerEmail ?? null)?.toLowerCase() === (command.customerEmail?.trim() ?? null)?.toLowerCase()
    ? { outcome: 'Existing', account: virtualAccountDto(existing) }
    : { outcome: 'ReferenceInUse' };

/** yyyyMMddHHmmss in UTC. */
const compactTimestamp = (d: Date) => d.toISOString().replace(/[-:T]/g, '').slice(0, 14);
