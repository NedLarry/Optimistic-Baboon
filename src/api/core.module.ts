import {
  type BeforeApplicationShutdown,
  type DynamicModule,
  Global,
  Inject,
  Injectable,
  Module,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type Provider,
} from '@nestjs/common';
import { AuditService } from '../application/audit.js';
import { AdminDirectDebitService, DirectDebitService, MandateNotifications, MandateService } from '../application/direct-debits.js';
import { AdminLedgerService, BalanceService } from '../application/ledger.js';
import { MerchantService } from '../application/merchants.js';
import { AdminPaymentService, CheckoutService, PaymentService } from '../application/payments.js';
import type { Logger } from '../application/ports.js';
import { AdminRefundService, RefundService } from '../application/refunds.js';
import { AdminTransferService, TransferService } from '../application/transfers.js';
import { VirtualAccountCredits, VirtualAccountService } from '../application/virtual-accounts.js';
import { WebhookService } from '../application/webhooks.js';
import type { Container } from '../container.js';
import { Database } from '../infrastructure/database.js';
import { WorkerHost } from '../workers.js';
import { FixedWindowLimiter } from './common/rate-limit.js';
import { APP_CONFIG, APP_LOGGER, CONTAINER } from './common/tokens.js';

/** Starts the background jobs with the application and lets running passes finish on shutdown. */
@Injectable()
class WorkersLifecycle implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly host: WorkerHost;

  constructor(
    @Inject(CONTAINER) private readonly container: Container,
    @Inject(APP_LOGGER) logger: Logger,
  ) {
    this.host = new WorkerHost(Object.values(container.jobs), container.config.workers.intervalSeconds, logger);
  }

  onApplicationBootstrap(): void {
    if (this.container.config.workers.enabled) this.host.start();
  }

  beforeApplicationShutdown(): Promise<void> {
    return this.host.stop();
  }
}

/**
 * Writes banks.json to Redis as the application starts, so an edited file takes effect on
 * restart, and closes the database pool, Redis and webhook connections once the HTTP server has
 * stopped. Startup waits a few seconds at most for Redis: without it the bank list is served
 * from the file, and written to Redis on first use once it is back.
 */
@Injectable()
class ContainerLifecycle implements OnApplicationBootstrap, OnApplicationShutdown {
  constructor(@Inject(CONTAINER) private readonly container: Container) {}

  async onApplicationBootstrap(): Promise<void> {
    if (await this.container.redis.ready(3_000)) await this.container.banks.seed();
  }

  onApplicationShutdown(): Promise<void> {
    return this.container.close();
  }
}

/**
 * Makes the composition root's services injectable. The application layer stays free of Nest:
 * its services are plain classes built in `container.ts`, registered here by class token, so
 * controllers ask for `@Inject(PaymentService)` like any Nest provider.
 */
@Global()
@Module({})
export class CoreModule {
  static forRoot(container: Container, logger: Logger): DynamicModule {
    const s = container.services;
    const exported: Provider[] = [
      { provide: CONTAINER, useValue: container },
      { provide: APP_CONFIG, useValue: container.config },
      { provide: APP_LOGGER, useValue: logger },
      { provide: Database, useValue: container.db },
      { provide: FixedWindowLimiter, useValue: new FixedWindowLimiter() },
      { provide: MerchantService, useValue: s.merchants },
      { provide: PaymentService, useValue: s.payments },
      { provide: AdminPaymentService, useValue: s.adminPayments },
      { provide: CheckoutService, useValue: s.checkout },
      { provide: RefundService, useValue: s.refunds },
      { provide: AdminRefundService, useValue: s.adminRefunds },
      { provide: TransferService, useValue: s.transfers },
      { provide: AdminTransferService, useValue: s.adminTransfers },
      { provide: VirtualAccountService, useValue: s.virtualAccounts },
      { provide: VirtualAccountCredits, useValue: s.inboundTransfers },
      { provide: MandateService, useValue: s.mandates },
      { provide: MandateNotifications, useValue: s.mandateNotifications },
      { provide: DirectDebitService, useValue: s.directDebits },
      { provide: AdminDirectDebitService, useValue: s.adminDirectDebits },
      { provide: BalanceService, useValue: s.balances },
      { provide: AdminLedgerService, useValue: s.adminLedger },
      { provide: WebhookService, useValue: s.webhooks },
      { provide: AuditService, useValue: s.audit },
    ];
    return {
      module: CoreModule,
      providers: [...exported, WorkersLifecycle, ContainerLifecycle],
      exports: exported.map((p) => (p as { provide: unknown }).provide as never),
    };
  }
}
