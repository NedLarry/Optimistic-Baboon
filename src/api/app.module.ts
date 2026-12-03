import { type DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import type { Logger as PinoLogger } from 'pino';
import type { Container } from '../container.js';
import { AccountModule } from './account/account.module.js';
import { AdminModule } from './admin/admin.module.js';
import { BalanceModule } from './balance/balance.module.js';
import { CheckoutModule } from './checkout/checkout.module.js';
import { AccessGuard } from './common/access.guard.js';
import { AuditCaptureInterceptor } from './common/audit.js';
import { ProblemDetailsFilter } from './common/problem.filter.js';
import type { ApiRequest } from './common/request.js';
import { CoreModule } from './core.module.js';
import { DirectDebitsModule } from './direct-debits/direct-debits.module.js';
import { HealthModule } from './health/health.module.js';
import { DocsModule } from './openapi/docs.module.js';
import { PaymentsModule } from './payments/payments.module.js';
import { PayoutsModule } from './payouts/payouts.module.js';
import { RefundsModule } from './refunds/refunds.module.js';
import { VirtualAccountsModule } from './virtual-accounts/virtual-accounts.module.js';
import { WebhooksModule } from './webhooks/webhooks.module.js';

export const redactCheckoutToken = (url: string) => url.replace(/(\/checkout\/)[A-Za-z0-9_-]{43}/, '$1[REDACTED]');

@Module({})
export class AppModule {
  static forRoot(container: Container, logger: PinoLogger): DynamicModule {
    return {
      module: AppModule,
      imports: [
        // Structured request logs; every line for a request carries its correlation id.
        LoggerModule.forRoot({
          pinoHttp: {
            logger,
            genReqId: (req) => (req as unknown as ApiRequest).correlationId,
            // On every line logged while handling the request, not only the access log.
            customProps: (req) => ({ correlationId: (req as unknown as ApiRequest).correlationId }),
            serializers: {
              // Method and path only, with checkout tokens removed: a token is enough to pay or
              // cancel its payment, so it must not sit in log storage.
              req: (req: { method: string; url: string }) => ({ method: req.method, url: redactCheckoutToken(req.url) }),
              res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
            },
          },
        }),
        CoreModule.forRoot(container, logger),
        HealthModule,
        CheckoutModule,
        PaymentsModule,
        RefundsModule,
        BalanceModule,
        PayoutsModule,
        VirtualAccountsModule,
        DirectDebitsModule,
        WebhooksModule,
        AccountModule,
        AdminModule,
        ...(container.config.apiDocsEnabled ? [DocsModule] : []),
      ],
      providers: [
        { provide: APP_GUARD, useClass: AccessGuard },
        { provide: APP_INTERCEPTOR, useClass: AuditCaptureInterceptor },
        { provide: APP_FILTER, useClass: ProblemDetailsFilter },
      ],
    };
  }
}
