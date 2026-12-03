import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Module, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import type { MerchantContext } from '../../application/ports.js';
import { TransferService } from '../../application/transfers.js';
import { TransferStatuses } from '../../domain/transfers.js';
import { Auth, CurrentMerchant, IdempotencyKey, Public, RateLimit } from '../common/decorators.js';
import { idempotentResponse } from '../common/idempotent.js';
import { found } from '../common/problem.js';
import { IdPipe, ZodPipe, accountNumber, amount, enumQuery, isUuid, optionalString, pageQuery, requiredString } from '../common/validation.js';

export const banksQuery = z.object({ currency: z.string().default('NGN'), type: z.string().optional() });
export const resolveQuery = z.object({ bankCode: requiredString(16), accountNumber: requiredString(32) });

export const createRecipientSchema = z.object({
  bankCode: requiredString(16),
  accountNumber,
  currency: z.string().regex(/^[A-Z]{3}$/).default('NGN'),
});

export const createTransferSchema = z.object({
  /** A saved recipient. Or omit it and give `bankCode` and `accountNumber`. */
  recipientId: z.string().refine(isUuid, 'Must be a UUID.').nullish(),
  bankCode: z.string().max(16).nullish(),
  accountNumber: accountNumber.nullish(),
  amount,
  reference: requiredString(100),
  reason: optionalString(200),
});

export const listQuery = z.object({ status: enumQuery(TransferStatuses), ...pageQuery });

@Controller('api/banks')
@Auth('secret')
export class BanksController {
  constructor(@Inject(TransferService) private readonly transfers: TransferService) {}

  /**
   * Banks you can pay out to (and debit). Served from Redis, seeded from banks.json. `type`
   * filters to commercial, microfinance or mobile_money. Public: it is the same for everyone,
   * so a checkout or sign-up form can show it before anyone has a key. Account-name lookup
   * (`resolve`, below) stays behind a secret key: it would tell anyone who owns an account.
   */
  @Get()
  @Public()
  @Header('Cache-Control', 'public, max-age=300')
  list(@Query(new ZodPipe(banksQuery)) q: z.infer<typeof banksQuery>) {
    return this.transfers.listBanks(q.currency, q.type);
  }

  /** Looks up the name on a bank account, to show your user before they confirm it. */
  @Get('resolve')
  resolve(@CurrentMerchant() merchant: MerchantContext, @Query(new ZodPipe(resolveQuery)) q: z.infer<typeof resolveQuery>) {
    return this.transfers.resolveAccount(merchant, q.bankCode, q.accountNumber);
  }
}

@Controller('api/transfer-recipients')
@Auth('secret')
export class TransferRecipientsController {
  constructor(@Inject(TransferService) private readonly transfers: TransferService) {}

  /** Saves a bank account to pay out to. The account name is looked up from the bank. */
  @Post()
  create(@CurrentMerchant() merchant: MerchantContext, @Body(new ZodPipe(createRecipientSchema)) body: z.infer<typeof createRecipientSchema>) {
    return this.transfers.createRecipient(merchant, body);
  }

  @Get()
  list(@CurrentMerchant() merchant: MerchantContext) {
    return this.transfers.listRecipients(merchant);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentMerchant() merchant: MerchantContext, @Param('id', IdPipe) id: string) {
    await this.transfers.deleteRecipient(merchant, id);
  }
}

@Controller('api/transfers')
@Auth('secret')
export class TransfersController {
  constructor(@Inject(TransferService) private readonly transfers: TransferService) {}

  /**
   * Pays out from your available balance, to a saved recipient or straight to bank details.
   * The amount and fee are reserved immediately; the transfer is sent asynchronously and
   * reported by webhook (202). Idempotent by Idempotency-Key; `reference` must be unique.
   */
  @Post()
  @RateLimit('financial')
  async create(
    @CurrentMerchant() merchant: MerchantContext,
    @IdempotencyKey() key: string,
    @Body(new ZodPipe(createTransferSchema)) body: z.infer<typeof createTransferSchema>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.transfers.create(merchant, key, body);
    return idempotentResponse(res, result, { status: 202, location: (t) => `/api/transfers/${t.id}`, key, resource: 'transfer', reference: body.reference });
  }

  @Get('verify/:reference')
  async verify(@CurrentMerchant() merchant: MerchantContext, @Param('reference') reference: string) {
    return found(await this.transfers.verify(merchant, reference));
  }

  @Get(':id')
  get(@CurrentMerchant() merchant: MerchantContext, @Param('id', IdPipe) id: string) {
    return this.transfers.get(merchant, id);
  }

  @Get()
  list(@CurrentMerchant() merchant: MerchantContext, @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    return this.transfers.list(merchant, q.status, q);
  }
}

@Module({ controllers: [BanksController, TransferRecipientsController, TransfersController] })
export class PayoutsModule {}
