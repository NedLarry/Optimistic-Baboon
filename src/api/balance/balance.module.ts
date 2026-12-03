import { Controller, Get, Inject, Module, Query } from '@nestjs/common';
import { z } from 'zod';
import { BalanceService } from '../../application/ledger.js';
import type { MerchantContext } from '../../application/ports.js';
import { Auth, CurrentMerchant } from '../common/decorators.js';
import { ZodPipe, pageQuery } from '../common/validation.js';

export const historyQuery = z.object({ currency: z.string().optional(), ...pageQuery });
export const pageOnly = z.object(pageQuery);

@Controller('api')
@Auth('secret')
export class BalanceController {
  constructor(@Inject(BalanceService) private readonly balances: BalanceService) {}

  /** `pending` is collected but not yet settled; `available` can be paid out or used for refunds. */
  @Get('balance')
  get(@CurrentMerchant() merchant: MerchantContext) {
    return this.balances.getBalances(merchant);
  }

  /** Every movement on your balance, newest first, with the running balance. */
  @Get('balance/history')
  history(@CurrentMerchant() merchant: MerchantContext, @Query(new ZodPipe(historyQuery)) q: z.infer<typeof historyQuery>) {
    return this.balances.getStatement(merchant, q.currency, q);
  }

  @Get('settlements')
  settlements(@CurrentMerchant() merchant: MerchantContext, @Query(new ZodPipe(pageOnly)) q: z.infer<typeof pageOnly>) {
    return this.balances.listSettlements(merchant, q);
  }
}

@Module({ controllers: [BalanceController] })
export class BalanceModule {}
