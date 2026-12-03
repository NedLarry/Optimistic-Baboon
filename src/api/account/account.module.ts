import { Controller, Get, HttpCode, Inject, Module, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../../application/audit.js';
import { MerchantService } from '../../application/merchants.js';
import type { MerchantContext } from '../../application/ports.js';
import { Auth, CurrentMerchant } from '../common/decorators.js';
import { ZodPipe, pageQuery } from '../common/validation.js';

export const pageOnly = z.object(pageQuery);

/** The calling merchant's own keys and audit trail. */
@Controller('api')
@Auth('secret')
export class AccountController {
  constructor(
    @Inject(MerchantService) private readonly merchants: MerchantService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Replaces the secret key used for this request (and any other active secret key in the same
   * mode) with a new one. The old key stops working immediately.
   */
  @Post('keys/roll')
  @HttpCode(200)
  roll(@CurrentMerchant() merchant: MerchantContext) {
    return this.merchants.rollSecretKey(merchant.merchantId, merchant.mode);
  }

  /** Every change made with your keys in this mode, newest first. */
  @Get('audit-logs')
  auditLogs(@CurrentMerchant() merchant: MerchantContext, @Query(new ZodPipe(pageOnly)) q: z.infer<typeof pageOnly>) {
    return this.audit.listMine(merchant, q);
  }
}

@Module({ controllers: [AccountController] })
export class AccountModule {}
