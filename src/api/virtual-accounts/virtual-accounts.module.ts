import { Body, Controller, Get, HttpCode, Inject, Module, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import type { MerchantContext } from '../../application/ports.js';
import { VirtualAccountService } from '../../application/virtual-accounts.js';
import { VirtualAccountStatuses } from '../../domain/virtual-accounts.js';
import { Auth, CurrentMerchant, RateLimit } from '../common/decorators.js';
import { ProblemError, found } from '../common/problem.js';
import { IdPipe, ZodPipe, accountNumber, amount, email, enumQuery, metadata, optionalString, pageQuery, requiredString, uuidQuery } from '../common/validation.js';

export const createSchema = z.object({
  /** Your identifier for the customer, e.g. their user id. One account per reference. */
  accountReference: requiredString(100),
  customerName: requiredString(100),
  customerEmail: email(320).nullish(),
  metadata,
});

export const simulateCreditSchema = z.object({
  amount,
  senderName: optionalString(100),
  senderAccountNumber: accountNumber.nullish(),
  senderBankName: optionalString(100),
  narration: optionalString(200),
  sessionId: z.string().min(1).max(64).nullish(),
});

export const listQuery = z.object({ status: enumQuery(VirtualAccountStatuses), ...pageQuery });
export const pageOnly = z.object(pageQuery);
export const creditsQuery = z.object({ virtualAccountId: uuidQuery, ...pageQuery });

/**
 * Dedicated bank account numbers for your customers. Money a customer sends to theirs by
 * ordinary bank transfer is credited to your balance and reported as a
 * `virtual_account.credited` webhook carrying their `accountReference`.
 */
@Controller('api/virtual-accounts')
@Auth('secret')
export class VirtualAccountsController {
  constructor(@Inject(VirtualAccountService) private readonly accounts: VirtualAccountService) {}

  /**
   * Issues an account number for a customer. Idempotent by `accountReference`: the same
   * reference and customer returns the account already issued (200); the same reference with
   * different customer details is a 409.
   */
  @Post()
  async create(
    @CurrentMerchant() merchant: MerchantContext,
    @Body(new ZodPipe(createSchema)) body: z.infer<typeof createSchema>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.accounts.create(merchant, body);
    switch (result.outcome) {
      case 'Created':
        res.status(201).setHeader('Location', `/api/virtual-accounts/${result.account.id}`);
        return result.account;
      case 'Existing':
        res.status(200);
        return result.account;
      case 'ReferenceInUse':
        throw new ProblemError(
          409,
          'Account reference in use',
          `An account already exists for reference '${body.accountReference}' with different customer details.`,
          'account_reference_in_use',
        );
    }
  }

  @Get('by-reference/:accountReference')
  async byReference(@CurrentMerchant() merchant: MerchantContext, @Param('accountReference') reference: string) {
    return found(await this.accounts.getByReference(merchant, reference));
  }

  @Get(':id')
  get(@CurrentMerchant() merchant: MerchantContext, @Param('id', IdPipe) id: string) {
    return this.accounts.get(merchant, id);
  }

  @Get()
  list(@CurrentMerchant() merchant: MerchantContext, @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    return this.accounts.list(merchant, q.status, q);
  }

  /** Stops the account receiving money. Transfers to it are refused until it is reactivated. */
  @Post(':id/deactivate')
  @HttpCode(200)
  deactivate(@CurrentMerchant() merchant: MerchantContext, @Param('id', IdPipe) id: string) {
    return this.accounts.deactivate(merchant, id);
  }

  @Post(':id/reactivate')
  @HttpCode(200)
  reactivate(@CurrentMerchant() merchant: MerchantContext, @Param('id', IdPipe) id: string) {
    return this.accounts.reactivate(merchant, id);
  }

  /** Transfers received on one account, newest first. */
  @Get(':id/credits')
  credits(@CurrentMerchant() merchant: MerchantContext, @Param('id', IdPipe) id: string, @Query(new ZodPipe(pageOnly)) q: z.infer<typeof pageOnly>) {
    return this.accounts.listCredits(merchant, id, q);
  }

  /**
   * Test mode only: behaves exactly as if the customer had sent a bank transfer. Reuse a
   * `sessionId` to see a repeated bank notification credited once (200).
   */
  @Post(':id/simulate-credit')
  @RateLimit('financial')
  async simulateCredit(
    @CurrentMerchant() merchant: MerchantContext,
    @Param('id', IdPipe) id: string,
    @Body(new ZodPipe(simulateCreditSchema)) body: z.infer<typeof simulateCreditSchema>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.accounts.simulateCredit(merchant, id, body);
    res.status(result.duplicate ? 200 : 201);
    return result.credit;
  }
}

@Controller('api/virtual-account-credits')
@Auth('secret')
export class VirtualAccountCreditsController {
  constructor(@Inject(VirtualAccountService) private readonly accounts: VirtualAccountService) {}

  /** Every transfer received on any of your virtual accounts, newest first. */
  @Get()
  list(@CurrentMerchant() merchant: MerchantContext, @Query(new ZodPipe(creditsQuery)) q: z.infer<typeof creditsQuery>) {
    return this.accounts.listCredits(merchant, q.virtualAccountId, q);
  }

  @Get(':id')
  get(@CurrentMerchant() merchant: MerchantContext, @Param('id', IdPipe) id: string) {
    return this.accounts.getCredit(merchant, id);
  }
}

@Module({ controllers: [VirtualAccountsController, VirtualAccountCreditsController] })
export class VirtualAccountsModule {}
