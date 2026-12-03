import { Body, Controller, Get, Inject, Module, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { PaymentService } from '../../application/payments.js';
import type { MerchantContext } from '../../application/ports.js';
import { PaymentStatuses } from '../../domain/payments.js';
import { Auth, CurrentMerchant, IdempotencyKey, RateLimit } from '../common/decorators.js';
import { idempotentResponse } from '../common/idempotent.js';
import { found } from '../common/problem.js';
import { IdPipe, ZodPipe, amount, dateQuery, email, enumQuery, metadata, optionalString, pageQuery, requiredString } from '../common/validation.js';

export const createPaymentSchema = z.object({
  /** Amount in the currency's minor unit (e.g. 150000 = NGN 1,500.00). */
  amount,
  currency: z.string({ error: 'This field is required.' }).regex(/^[A-Z]{3}$/, 'Currency must be a three-letter uppercase ISO 4217 code.'),
  reference: requiredString(100),
  description: optionalString(500),
  customerEmail: email(320),
  callbackUrl: z
    .string()
    .max(2048, 'Must be at most 2048 characters.')
    .regex(/^(https?|ftp):\/\//i, 'Must be an absolute http(s) URL.')
    .nullish(),
  metadata,
  expiresInMinutes: z.number().int().min(5).max(7 * 24 * 60).nullish(),
});

export const listQuery = z.object({ status: enumQuery(PaymentStatuses), from: dateQuery, to: dateQuery, ...pageQuery });

@Controller('api/payments')
@Auth('secret')
export class PaymentsController {
  constructor(@Inject(PaymentService) private readonly payments: PaymentService) {}

  /**
   * Creates a payment. Idempotent: retrying with the same Idempotency-Key and body returns the
   * original payment; reusing a key with a different body is a 422.
   */
  @Post()
  @RateLimit('financial')
  async create(
    @CurrentMerchant() merchant: MerchantContext,
    @IdempotencyKey() key: string,
    @Body(new ZodPipe(createPaymentSchema)) body: z.infer<typeof createPaymentSchema>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.payments.create(merchant, key, body);
    return idempotentResponse(res, result, { status: 201, location: (p) => `/api/payments/${p.id}`, key, resource: 'payment', reference: body.reference });
  }

  /** Lists payments, newest first. */
  @Get()
  list(@CurrentMerchant() merchant: MerchantContext, @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    return this.payments.list(merchant, { status: q.status, createdFrom: q.from, createdTo: q.to }, q);
  }

  /**
   * Looks a payment up by your reference. Call this — not the customer's redirect — to decide
   * whether to fulfil an order: only `status: Succeeded` means you were paid.
   */
  @Get('verify/:reference')
  async verify(@CurrentMerchant() merchant: MerchantContext, @Param('reference') reference: string) {
    return found(await this.payments.verify(merchant, reference));
  }

  @Get(':id')
  async get(@CurrentMerchant() merchant: MerchantContext, @Param('id', IdPipe) id: string) {
    return found(await this.payments.getById(merchant, id));
  }
}

@Module({ controllers: [PaymentsController] })
export class PaymentsModule {}
