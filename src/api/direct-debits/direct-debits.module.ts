import { Body, Controller, Get, HttpCode, Inject, Module, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { DirectDebitService, MandateService } from '../../application/direct-debits.js';
import type { MerchantContext } from '../../application/ports.js';
import { DirectDebitStatuses, MandateStatuses } from '../../domain/direct-debits.js';
import { Auth, CurrentMerchant, IdempotencyKey, RateLimit } from '../common/decorators.js';
import { idempotentResponse } from '../common/idempotent.js';
import { found } from '../common/problem.js';
import {
  IdPipe,
  ZodPipe,
  accountNumber,
  amount,
  email,
  enumQuery,
  isUuid,
  metadata,
  optionalString,
  pageQuery,
  requiredString,
  uuidQuery,
} from '../common/validation.js';

const isoDateTime = z
  .string()
  .refine((s) => !Number.isNaN(Date.parse(s)), 'Must be an ISO 8601 date-time.')
  .transform((s) => new Date(s))
  .nullish()
  .meta({ format: 'date-time' });

export const createMandateSchema = z.object({
  /** The customer's bank and account. The account name is looked up from the bank. */
  bankCode: requiredString(16),
  accountNumber,
  customerEmail: email(320),
  /** The most any single debit may take, in minor units. */
  maxAmount: amount,
  /** Your reference, e.g. a subscription id. Unique. */
  reference: requiredString(100),
  /** Default: now. */
  startsAt: isoDateTime,
  /** Default: until cancelled. */
  endsAt: isoDateTime,
  /** Shown to the customer when they authorize, e.g. "Gym membership". */
  description: optionalString(200),
  metadata,
});

export const cancelSchema = z.object({ reason: optionalString(200) }).optional();
export const simulateAuthorizationSchema = z.object({ approved: z.boolean({ error: 'This field is required.' }) });
export const mandatesQuery = z.object({ status: enumQuery(MandateStatuses), ...pageQuery });

export const createDebitSchema = z.object({
  mandateId: z.string({ error: 'This field is required.' }).refine(isUuid, 'Must be a UUID.'),
  amount,
  /** Your reference, e.g. an invoice id. Unique. */
  reference: requiredString(100),
  /** What the customer's bank statement shows. */
  narration: optionalString(100),
});

export const debitsQuery = z.object({ mandateId: uuidQuery, status: enumQuery(DirectDebitStatuses), ...pageQuery });

/**
 * Mandates: a customer's authority, given at their bank, for you to debit their account. Create
 * one, the customer authorizes it (`mandate.active`), then debit it whenever a payment is due.
 */
@Controller('api/mandates')
@Auth('secret')
export class MandatesController {
  constructor(@Inject(MandateService) private readonly mandates: MandateService) {}

  /**
   * Asks the customer to authorize debits from their account, up to `maxAmount` each. The
   * mandate is Pending until they do, and expires if they don't. Idempotent by
   * Idempotency-Key; `reference` must be unique.
   */
  @Post()
  @RateLimit('financial')
  async create(
    @CurrentMerchant() merchant: MerchantContext,
    @IdempotencyKey() key: string,
    @Body(new ZodPipe(createMandateSchema)) body: z.infer<typeof createMandateSchema>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.mandates.create(merchant, key, body);
    return idempotentResponse(res, result, { status: 201, location: (m) => `/api/mandates/${m.id}`, key, resource: 'mandate', reference: body.reference });
  }

  @Get()
  list(@CurrentMerchant() merchant: MerchantContext, @Query(new ZodPipe(mandatesQuery)) q: z.infer<typeof mandatesQuery>) {
    return this.mandates.list(merchant, q.status, q);
  }

  @Get('by-reference/:reference')
  async byReference(@CurrentMerchant() merchant: MerchantContext, @Param('reference') reference: string) {
    return found(await this.mandates.getByReference(merchant, reference));
  }

  @Get(':id')
  get(@CurrentMerchant() merchant: MerchantContext, @Param('id', IdPipe) id: string) {
    return this.mandates.get(merchant, id);
  }

  /** Stops all further debits. Debits already queued are refused when they come up for dispatch. */
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@CurrentMerchant() merchant: MerchantContext, @Param('id', IdPipe) id: string, @Body(new ZodPipe(cancelSchema)) body: z.infer<typeof cancelSchema>) {
    return this.mandates.cancel(merchant, id, body?.reason ?? null);
  }

  /** Test mode only: behaves as if the customer approved (or declined) the mandate at their bank. */
  @Post(':id/simulate-authorization')
  @HttpCode(200)
  simulateAuthorization(
    @CurrentMerchant() merchant: MerchantContext,
    @Param('id', IdPipe) id: string,
    @Body(new ZodPipe(simulateAuthorizationSchema)) body: z.infer<typeof simulateAuthorizationSchema>,
  ) {
    return this.mandates.simulateAuthorization(merchant, id, body.approved);
  }
}

@Controller('api/direct-debits')
@Auth('secret')
export class DirectDebitsController {
  constructor(@Inject(DirectDebitService) private readonly debits: DirectDebitService) {}

  /**
   * Debits a customer's account under an active mandate. Queued and sent to their bank
   * asynchronously (202); the outcome arrives by webhook. Idempotent by Idempotency-Key;
   * `reference` must be unique.
   */
  @Post()
  @RateLimit('financial')
  async create(
    @CurrentMerchant() merchant: MerchantContext,
    @IdempotencyKey() key: string,
    @Body(new ZodPipe(createDebitSchema)) body: z.infer<typeof createDebitSchema>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.debits.create(merchant, key, body);
    return idempotentResponse(res, result, { status: 202, location: (d) => `/api/direct-debits/${d.id}`, key, resource: 'direct debit', reference: body.reference });
  }

  /** Looks a debit up by your reference. Only `status: Succeeded` means you were paid. */
  @Get('verify/:reference')
  async verify(@CurrentMerchant() merchant: MerchantContext, @Param('reference') reference: string) {
    return found(await this.debits.verify(merchant, reference));
  }

  @Get(':id')
  get(@CurrentMerchant() merchant: MerchantContext, @Param('id', IdPipe) id: string) {
    return this.debits.get(merchant, id);
  }

  @Get()
  list(@CurrentMerchant() merchant: MerchantContext, @Query(new ZodPipe(debitsQuery)) q: z.infer<typeof debitsQuery>) {
    return this.debits.list(merchant, { mandateId: q.mandateId, status: q.status }, q);
  }
}

@Module({ controllers: [MandatesController, DirectDebitsController] })
export class DirectDebitsModule {}
