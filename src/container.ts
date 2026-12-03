/**
 * The composition root: builds every service from configuration. Tests pass overrides (a
 * clock they can move, a webhook receiver, a counting payout processor) instead of mocking
 * anything inside the application.
 */
import { AuditService } from './application/audit.js';
import { AdminDirectDebitService, DirectDebitCompletion, DirectDebitService, MandateNotifications, MandateService } from './application/direct-debits.js';
import {
  DeliverWebhooksJob,
  DispatchDirectDebitsJob,
  DispatchTransfersJob,
  ExpireMandatesJob,
  ExpirePaymentsJob,
  SettleBalancesJob,
} from './application/jobs.js';
import { AdminLedgerService, BalanceService, LedgerService } from './application/ledger.js';
import { MerchantService } from './application/merchants.js';
import { AdminPaymentService, CheckoutService, PaymentCompletion, PaymentService } from './application/payments.js';
import {
  type BankDirectory,
  type Clock,
  type DirectDebitProcessor,
  type Logger,
  type PaymentProcessor,
  type PayoutProcessor,
  type RecurringJob,
  type Repositories,
  type WebhookSender,
  systemClock,
} from './application/ports.js';
import { AdminRefundService, RefundCompletion, RefundService } from './application/refunds.js';
import { AdminTransferService, TransferCompletion, TransferService } from './application/transfers.js';
import { VirtualAccountCredits, VirtualAccountService } from './application/virtual-accounts.js';
import { EventPublisher, WebhookService } from './application/webhooks.js';
import type { AppConfig } from './config.js';
import { ListedBankDirectory, RedisBankList, RedisConnection, loadBanksFile } from './infrastructure/banks.js';
import { Database, createPrismaClient } from './infrastructure/database.js';
import { PrismaDirectDebitRepository } from './infrastructure/repositories/direct-debits.js';
import { PrismaLedgerRepository, PrismaWebhookRepository } from './infrastructure/repositories/ledger.js';
import { PrismaApiKeyRepository, PrismaAuditLogRepository, PrismaMerchantRepository } from './infrastructure/repositories/merchants.js';
import { PrismaPaymentRepository, PrismaRefundRepository } from './infrastructure/repositories/payments.js';
import { PrismaTransferRepository, PrismaVirtualAccountRepository } from './infrastructure/repositories/transfers.js';
import { SimulatedBankNetwork, SimulatedPaymentProcessor } from './infrastructure/simulators.js';
import { HttpWebhookSender } from './infrastructure/webhook-sender.js';

export interface ContainerOverrides {
  clock?: Clock;
  logger?: Logger;
  paymentProcessor?: PaymentProcessor;
  bankDirectory?: BankDirectory;
  payoutProcessor?: PayoutProcessor;
  directDebitProcessor?: DirectDebitProcessor;
  webhookSender?: WebhookSender;
}

const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

export function createContainer(config: AppConfig, overrides: ContainerOverrides = {}) {
  const clock = overrides.clock ?? systemClock;
  const logger = overrides.logger ?? silentLogger;
  const db = new Database(createPrismaClient(config.databaseUrl, config.databasePoolSize));

  // Which banks exist comes from banks.json, served through Redis. Account-name lookup, the card
  // processor and the bank rails are simulators until real integrations implement
  // AccountNameLookup, PaymentProcessor, PayoutProcessor and DirectDebitProcessor (in both modes
  // — see README).
  const redis = new RedisConnection(config.redisUrl, logger);
  const banks = new RedisBankList(redis.client, loadBanksFile(config.banksFile), logger);
  const bank = new SimulatedBankNetwork();
  const processor = overrides.paymentProcessor ?? new SimulatedPaymentProcessor();
  const bankDirectory = overrides.bankDirectory ?? new ListedBankDirectory(banks, bank);
  const payouts = overrides.payoutProcessor ?? bank;
  const debitProcessor = overrides.directDebitProcessor ?? bank;
  const httpSender = overrides.webhookSender ? null : new HttpWebhookSender(config.webhooks);
  const webhookSender = overrides.webhookSender ?? httpSender!;

  const repos: Repositories = {
    merchants: new PrismaMerchantRepository(db),
    apiKeys: new PrismaApiKeyRepository(db),
    payments: new PrismaPaymentRepository(db),
    refunds: new PrismaRefundRepository(db),
    transfers: new PrismaTransferRepository(db),
    virtualAccounts: new PrismaVirtualAccountRepository(db),
    directDebits: new PrismaDirectDebitRepository(db),
    ledger: new PrismaLedgerRepository(db, clock),
    webhooks: new PrismaWebhookRepository(db),
    auditLogs: new PrismaAuditLogRepository(db),
  };

  const ledger = new LedgerService(repos.ledger, clock);
  const events = new EventPublisher(repos.webhooks, clock);
  const paymentCompletion = new PaymentCompletion(repos.payments, db, ledger, config.fees, events, config.payments, clock);
  const refundCompletion = new RefundCompletion(repos.refunds, repos.payments, ledger, events, db, clock);
  const transferCompletion = new TransferCompletion(repos.transfers, ledger, events, db, clock);
  const credits = new VirtualAccountCredits(repos.virtualAccounts, ledger, events, config.fees, db, clock);
  const mandateNotifications = new MandateNotifications(repos.directDebits, events, db, clock);
  const directDebitCompletion = new DirectDebitCompletion(repos.directDebits, ledger, config.fees, events, db, clock);

  const services = {
    merchants: new MerchantService(repos.merchants, repos.apiKeys, db, clock),
    payments: new PaymentService(repos.payments, config.payments, config.fees, clock),
    adminPayments: new AdminPaymentService(repos.payments, paymentCompletion, config.payments, clock),
    checkout: new CheckoutService(repos.payments, repos.merchants, processor, paymentCompletion, db, clock, logger),
    refunds: new RefundService(repos.refunds, repos.payments, ledger, processor, refundCompletion, db, clock, logger),
    adminRefunds: new AdminRefundService(repos.refunds, refundCompletion, clock),
    transfers: new TransferService(repos.transfers, bankDirectory, ledger, config.fees, db, clock),
    adminTransfers: new AdminTransferService(repos.transfers, transferCompletion, clock),
    virtualAccounts: new VirtualAccountService(repos.virtualAccounts, repos.merchants, credits, config.virtualAccounts, config.fees, clock),
    inboundTransfers: credits,
    mandates: new MandateService(repos.directDebits, bankDirectory, mandateNotifications, events, config.fees, config.directDebits, db, clock),
    mandateNotifications,
    directDebits: new DirectDebitService(repos.directDebits, db, clock),
    adminDirectDebits: new AdminDirectDebitService(repos.directDebits, directDebitCompletion, clock),
    balances: new BalanceService(repos.ledger),
    adminLedger: new AdminLedgerService(repos.ledger),
    webhooks: new WebhookService(repos.webhooks, db, config.webhooks, clock),
    audit: new AuditService(repos.auditLogs),
  };

  const jobs = {
    expirePayments: new ExpirePaymentsJob(repos.payments, clock),
    settleBalances: new SettleBalancesJob(repos.payments, repos.virtualAccounts, repos.directDebits, repos.ledger, ledger, db, config.settlement, clock),
    deliverWebhooks: new DeliverWebhooksJob(repos.webhooks, webhookSender, db, config.webhooks, clock, logger),
    dispatchTransfers: new DispatchTransfersJob(repos.transfers, payouts, transferCompletion, db, clock, logger),
    expireMandates: new ExpireMandatesJob(repos.directDebits, clock),
    dispatchDirectDebits: new DispatchDirectDebitsJob(repos.directDebits, debitProcessor, directDebitCompletion, db, clock, logger),
  } satisfies Record<string, RecurringJob>;

  return {
    config,
    clock,
    db,
    redis,
    banks,
    repos,
    services,
    jobs,
    async close() {
      await httpSender?.close();
      await redis.close();
      await db.prisma.$disconnect();
    },
  };
}

export type Container = ReturnType<typeof createContainer>;
