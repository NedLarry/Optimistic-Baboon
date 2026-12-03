import { Body, Controller, Get, HttpCode, Inject, Module, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { AuditService } from '../../application/audit.js';
import { AdminDirectDebitService, MandateEvents, MandateNotifications } from '../../application/direct-debits.js';
import { AdminLedgerService } from '../../application/ledger.js';
import { MerchantService } from '../../application/merchants.js';
import { AdminPaymentService } from '../../application/payments.js';
import { AdminRefundService } from '../../application/refunds.js';
import { AdminTransferService } from '../../application/transfers.js';
import { VirtualAccountCredits } from '../../application/virtual-accounts.js';
import { Modes } from '../../domain/common.js';
import { Auth } from '../common/decorators.js';
import { IdPipe, ZodPipe, accountNumber, amount, email, enumQuery, integerQuery, optionalString, pageQuery, requiredString, uuidQuery } from '../common/validation.js';

export const createMerchantSchema = z.object({ name: requiredString(200), email: email(320) });
export const rollQuery = z.object({ mode: enumQuery(Modes) });
export const stuckQuery = z.object({ olderThanMinutes: integerQuery(10).transform((n) => Math.max(0, n)) });
export const resolvePaymentSchema = z.object({
  succeeded: z.boolean({ error: 'This field is required.' }),
  failureCode: z.string().max(64).nullish(),
  note: z.string().max(90).nullish(),
});
export const resolveSchema = z.object({ succeeded: z.boolean({ error: 'This field is required.' }), note: z.string().max(90).nullish() });
export const inboundTransferSchema = z.object({
  /** "Live" (the default) or "Test". */
  mode: z.enum(Modes).default('Live'),
  accountNumber,
  amount,
  /** The interbank session id. A repeated notification with the same id credits nothing. */
  sessionId: requiredString(64),
  senderName: optionalString(100),
  senderAccountNumber: accountNumber.nullish(),
  senderBankName: optionalString(100),
  narration: optionalString(200),
});
export const mandateNotificationSchema = z.object({
  /** "Live" (the default) or "Test". */
  mode: z.enum(Modes).default('Live'),
  /** The code the customer's bank knows the mandate by. */
  mandateCode: requiredString(32),
  event: z.enum(MandateEvents, { error: `Must be one of: ${MandateEvents.join(', ')}.` }),
  reason: optionalString(200),
});
export const auditQuery = z.object({ merchantId: uuidQuery, ...pageQuery });

/** Onboarding, for the platform operator. */
@Controller('api/admin/merchants')
@Auth('admin')
export class AdminMerchantsController {
  constructor(@Inject(MerchantService) private readonly merchants: MerchantService) {}

  /**
   * Creates a merchant with test and live key pairs. The keys are in this response and nowhere
   * else — they are stored only as hashes.
   */
  @Post()
  async create(@Body(new ZodPipe(createMerchantSchema)) body: z.infer<typeof createMerchantSchema>, @Res({ passthrough: true }) res: Response) {
    const created = await this.merchants.create(body.name, body.email);
    res.setHeader('Location', `/api/admin/merchants/${created.merchant.id}`);
    return created;
  }

  @Get(':id')
  get(@Param('id', IdPipe) id: string) {
    return this.merchants.get(id);
  }

  /** Allows the merchant's live keys to be used (normally after KYC review). */
  @Post(':id/enable-live')
  @HttpCode(200)
  enableLive(@Param('id', IdPipe) id: string) {
    return this.merchants.enableLive(id);
  }

  /** Revokes the merchant's secret key for a mode and issues a new one, e.g. after a leak. */
  @Post(':id/keys/roll')
  @HttpCode(200)
  rollKey(@Param('id', IdPipe) id: string, @Query(new ZodPipe(rollQuery)) q: z.infer<typeof rollQuery>) {
    return this.merchants.rollSecretKey(id, q.mode ?? 'Test');
  }
}

/** Outcomes the processor or bank never reported, and recording what was confirmed out of band. */
@Controller('api/admin')
@Auth('admin')
export class AdminReconciliationController {
  constructor(
    @Inject(AdminPaymentService) private readonly payments: AdminPaymentService,
    @Inject(AdminRefundService) private readonly refunds: AdminRefundService,
    @Inject(AdminTransferService) private readonly transfers: AdminTransferService,
    @Inject(AdminDirectDebitService) private readonly directDebits: AdminDirectDebitService,
    @Inject(AdminLedgerService) private readonly ledger: AdminLedgerService,
  ) {}

  @Get('payments/stuck')
  stuckPayments(@Query(new ZodPipe(stuckQuery)) q: z.infer<typeof stuckQuery>) {
    return this.payments.listStuck(q.olderThanMinutes);
  }

  @Post('payments/:id/resolve')
  @HttpCode(200)
  resolvePayment(@Param('id', IdPipe) id: string, @Body(new ZodPipe(resolvePaymentSchema)) body: z.infer<typeof resolvePaymentSchema>) {
    return this.payments.resolve(id, body);
  }

  @Get('refunds/stuck')
  stuckRefunds(@Query(new ZodPipe(stuckQuery)) q: z.infer<typeof stuckQuery>) {
    return this.refunds.listStuck(q.olderThanMinutes);
  }

  @Post('refunds/:id/resolve')
  @HttpCode(200)
  resolveRefund(@Param('id', IdPipe) id: string, @Body(new ZodPipe(resolveSchema)) body: z.infer<typeof resolveSchema>) {
    return this.refunds.resolve(id, body);
  }

  @Get('transfers/stuck')
  stuckTransfers(@Query(new ZodPipe(stuckQuery)) q: z.infer<typeof stuckQuery>) {
    return this.transfers.listStuck(q.olderThanMinutes);
  }

  @Post('transfers/:id/resolve')
  @HttpCode(200)
  resolveTransfer(@Param('id', IdPipe) id: string, @Body(new ZodPipe(resolveSchema)) body: z.infer<typeof resolveSchema>) {
    return this.transfers.resolve(id, body);
  }

  @Get('direct-debits/stuck')
  stuckDirectDebits(@Query(new ZodPipe(stuckQuery)) q: z.infer<typeof stuckQuery>) {
    return this.directDebits.listStuck(q.olderThanMinutes);
  }

  @Post('direct-debits/:id/resolve')
  @HttpCode(200)
  resolveDirectDebit(@Param('id', IdPipe) id: string, @Body(new ZodPipe(resolvePaymentSchema)) body: z.infer<typeof resolvePaymentSchema>) {
    return this.directDebits.resolve(id, body);
  }

  /** Every account's balance and whether the ledger's invariants hold. */
  @Get('ledger/reconciliation')
  reconcile() {
    return this.ledger.reconcile();
  }
}

/**
 * The partner bank's notification of a transfer into a virtual account. This is where a bank
 * integration (or an operator replaying a missed notification) feeds money in, in either mode.
 * Idempotent by `sessionId`: a repeat is answered 200 with the original credit.
 */
@Controller('api/admin/inbound-transfers')
@Auth('admin')
export class AdminInboundTransfersController {
  constructor(@Inject(VirtualAccountCredits) private readonly credits: VirtualAccountCredits) {}

  @Post()
  async record(@Body(new ZodPipe(inboundTransferSchema)) body: z.infer<typeof inboundTransferSchema>, @Res({ passthrough: true }) res: Response) {
    const { mode, ...transfer } = body;
    const result = await this.credits.receive(mode, transfer);
    res.status(result.duplicate ? 200 : 201);
    return result.credit;
  }
}

/**
 * The bank network's notification that a customer authorized, declined or cancelled a mandate.
 * This is where a direct-debit network integration (or an operator replaying a missed
 * notification) reports mandate changes. A repeat changes nothing and is answered the same.
 */
@Controller('api/admin/mandate-notifications')
@Auth('admin')
export class AdminMandateNotificationsController {
  constructor(@Inject(MandateNotifications) private readonly notifications: MandateNotifications) {}

  @Post()
  @HttpCode(200)
  async record(@Body(new ZodPipe(mandateNotificationSchema)) body: z.infer<typeof mandateNotificationSchema>) {
    const { mode, ...notification } = body;
    return (await this.notifications.apply(mode, notification)).mandate;
  }
}

@Controller('api/admin/audit-logs')
@Auth('admin')
export class AdminAuditController {
  constructor(@Inject(AuditService) private readonly audit: AuditService) {}

  /** The platform-wide audit trail, optionally for one merchant. */
  @Get()
  list(@Query(new ZodPipe(auditQuery)) q: z.infer<typeof auditQuery>) {
    return this.audit.list(q.merchantId, q);
  }
}

@Module({
  controllers: [
    AdminMerchantsController,
    AdminReconciliationController,
    AdminInboundTransfersController,
    AdminMandateNotificationsController,
    AdminAuditController,
  ],
})
export class AdminModule {}
