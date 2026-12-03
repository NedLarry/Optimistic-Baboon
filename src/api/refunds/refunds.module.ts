import { Body, Controller, Get, Inject, Module, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import type { MerchantContext } from '../../application/ports.js';
import { RefundService } from '../../application/refunds.js';
import { Auth, CurrentMerchant, IdempotencyKey, RateLimit } from '../common/decorators.js';
import { idempotentResponse } from '../common/idempotent.js';
import { IdPipe, ZodPipe, amount, isUuid, optionalString, pageQuery, uuidQuery } from '../common/validation.js';

export const createRefundSchema = z.object({
  paymentId: z.string({ error: 'This field is required.' }).refine(isUuid, 'Must be a UUID.'),
  /** Omit to refund everything still refundable. */
  amount: amount.nullish(),
  reason: optionalString(500),
});

export const listQuery = z.object({ paymentId: uuidQuery, ...pageQuery });

@Controller('api/refunds')
@Auth('secret')
export class RefundsController {
  constructor(@Inject(RefundService) private readonly refunds: RefundService) {}

  /**
   * Refunds a succeeded payment, in full (omit `amount`) or in part. Taken from the pending
   * balance first, then available. Idempotent by Idempotency-Key.
   */
  @Post()
  @RateLimit('financial')
  async create(
    @CurrentMerchant() merchant: MerchantContext,
    @IdempotencyKey() key: string,
    @Body(new ZodPipe(createRefundSchema)) body: z.infer<typeof createRefundSchema>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.refunds.create(merchant, key, body);
    return idempotentResponse(res, result, { status: 201, location: (r) => `/api/refunds/${r.id}`, key, resource: 'refund' });
  }

  @Get(':id')
  get(@CurrentMerchant() merchant: MerchantContext, @Param('id', IdPipe) id: string) {
    return this.refunds.get(merchant, id);
  }

  @Get()
  list(@CurrentMerchant() merchant: MerchantContext, @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    return this.refunds.list(merchant, q.paymentId, q);
  }
}

@Module({ controllers: [RefundsController] })
export class RefundsModule {}
