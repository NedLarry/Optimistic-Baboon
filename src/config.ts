import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { type CurrencyFees, type DirectDebitOptions, Fees, type PaymentOptions, type SettlementOptions, type VirtualAccountOptions, WebhookOptions } from './application/options.js';

export interface RateLimitWindow {
  permitLimit: number;
  windowSeconds: number;
}

export interface AppConfig {
  env: string;
  host: string;
  port: number;
  logLevel: string;
  /** Express `trust proxy`: the proxy addresses whose X-Forwarded-For is believed. Off by default. */
  trustProxy: boolean | string;
  databaseUrl: string;
  databasePoolSize: number;
  /** Redis: the bank list is served from it. */
  redisUrl: string;
  /** The bank list Redis is seeded from. */
  banksFile: string;
  /** The platform operator's key. Null (or under 32 characters) disables the admin API. */
  adminApiKey: string | null;
  /** Serve the OpenAPI document at /openapi.json and Swagger UI at /docs. */
  apiDocsEnabled: boolean;
  payments: PaymentOptions;
  fees: Fees;
  settlement: SettlementOptions;
  webhooks: WebhookOptions;
  virtualAccounts: VirtualAccountOptions;
  directDebits: DirectDebitOptions;
  rateLimits: { global: RateLimitWindow; financial: RateLimitWindow; checkout: RateLimitWindow };
  workers: { enabled: boolean; intervalSeconds: Record<string, number> };
}

const int = (fallback: number, min = 0) => z.coerce.number().int().min(min).default(fallback);
const bool = (fallback: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .default(fallback ? 'true' : 'false')
    .transform((v) => v === 'true' || v === '1');
const window = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((v, ctx) => {
      const m = /^(\d+)\/(\d+)$/.exec(v.trim());
      if (!m) {
        ctx.addIssue({ code: 'custom', message: 'Expected "<permits>/<window seconds>", e.g. "100/60".' });
        return z.NEVER;
      }
      return { permitLimit: Number(m[1]), windowSeconds: Math.max(1, Number(m[2])) };
    });

const feeSchedule = z
  .object({
    percentBps: z.number().int().min(0),
    flat: z.number().int().min(0),
    flatWaivedBelow: z.number().int().min(0),
    cap: z.number().int().min(0),
    transferFlat: z.number().int().min(0),
    virtualAccountPercentBps: z.number().int().min(0),
    virtualAccountCap: z.number().int().min(0),
    directDebitPercentBps: z.number().int().min(0),
    directDebitCap: z.number().int().min(0),
  })
  .partial()
  .strict();

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: int(5139, 1),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: z.string().optional(),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required.'),
  DATABASE_POOL_SIZE: int(20, 1),
  REDIS_URL: z.string({ error: 'REDIS_URL is required.' }).regex(/^rediss?:\/\//, 'REDIS_URL must be a redis:// or rediss:// URL.'),
  BANKS_FILE: z.string().min(1).optional(),
  ADMIN_API_KEY: z.string().optional(),
  API_DOCS_ENABLED: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true' || v === '1')),
  PAYMENTS_DEFAULT_EXPIRY_MINUTES: int(60, 1),
  CHECKOUT_BASE_URL: z.url().default('http://localhost:5139'),
  /** JSON overrides merged into the default fee schedules, e.g. {"NGN":{"percentBps":100},"GHS":{...}}. */
  FEES: z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (!v) return undefined;
      try {
        return z.record(z.string().regex(/^[A-Z]{3}$/), feeSchedule).parse(JSON.parse(v)) as Record<string, Partial<CurrencyFees>>;
      } catch (e) {
        ctx.addIssue({ code: 'custom', message: `FEES must be JSON fee schedules keyed by currency: ${(e as Error).message}` });
        return z.NEVER;
      }
    }),
  SETTLEMENT_DELAY_MINUTES: int(24 * 60),
  WEBHOOKS_RETRY_SCHEDULE_SECONDS: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',').map((s) => Number(s.trim())) : undefined))
    .refine((v) => v === undefined || v.every((n) => Number.isInteger(n) && n > 0), 'Comma-separated positive integers.'),
  WEBHOOKS_TIMEOUT_SECONDS: int(10, 1),
  WEBHOOKS_BATCH_SIZE: int(20, 1),
  WEBHOOKS_ALLOW_PRIVATE_NETWORKS: bool(false),
  VIRTUAL_ACCOUNTS_BANK_CODE: z.string().regex(/^[0-9]{3}$/).default('999'),
  VIRTUAL_ACCOUNTS_BANK_NAME: z.string().min(1).default('Instantly Test Bank'),
  VIRTUAL_ACCOUNTS_CURRENCY: z.string().regex(/^[A-Z]{3}$/).default('NGN'),
  DIRECT_DEBIT_AUTHORIZATION_HOURS: int(72, 1),
  RATE_LIMIT_GLOBAL: window('1000/60'),
  RATE_LIMIT_FINANCIAL: window('100/60'),
  RATE_LIMIT_CHECKOUT: window('20/60'),
  WORKERS_ENABLED: bool(true),
  WORKER_INTERVAL_EXPIRE_PAYMENTS: int(30, 1),
  WORKER_INTERVAL_SETTLE_BALANCES: int(60, 1),
  WORKER_INTERVAL_DELIVER_WEBHOOKS: int(5, 1),
  WORKER_INTERVAL_DISPATCH_TRANSFERS: int(5, 1),
  WORKER_INTERVAL_EXPIRE_MANDATES: int(60, 1),
  WORKER_INTERVAL_DISPATCH_DIRECT_DEBITS: int(5, 1),
});

/** The start of the key in .env.example (and anything derived from it). */
const ExampleAdminKeyPrefix = 'dev-admin-key-not-for-production';

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success)
    throw new Error(`Invalid configuration:\n${parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`);
  const e = parsed.data;

  // The example key is published with the code: anyone could use it. Never accept it live.
  if (e.NODE_ENV === 'production' && e.ADMIN_API_KEY?.startsWith(ExampleAdminKeyPrefix))
    throw new Error('ADMIN_API_KEY is the development example key. Generate a new one for production (see README, "Authentication").');

  // Private-network webhook delivery exists for local development only: in production a
  // merchant could point a webhook at Instantly's own internal services.
  if (e.WEBHOOKS_ALLOW_PRIVATE_NETWORKS && e.NODE_ENV === 'production')
    throw new Error('WEBHOOKS_ALLOW_PRIVATE_NETWORKS must not be enabled in production.');

  return {
    env: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    trustProxy: e.TRUST_PROXY === undefined || e.TRUST_PROXY === '' ? false : e.TRUST_PROXY === 'true' ? true : e.TRUST_PROXY,
    databaseUrl: e.DATABASE_URL,
    databasePoolSize: e.DATABASE_POOL_SIZE,
    redisUrl: e.REDIS_URL,
    // Next to this module: src/banks.json under tsx, dist/banks.json once built (the build copies it).
    banksFile: e.BANKS_FILE ?? fileURLToPath(new URL('./banks.json', import.meta.url)),
    adminApiKey: e.ADMIN_API_KEY && e.ADMIN_API_KEY.length >= 32 ? e.ADMIN_API_KEY : null,
    // On by default everywhere but production, where it must be asked for.
    apiDocsEnabled: e.API_DOCS_ENABLED ?? e.NODE_ENV !== 'production',
    payments: { defaultExpiryMinutes: e.PAYMENTS_DEFAULT_EXPIRY_MINUTES, checkoutBaseUrl: e.CHECKOUT_BASE_URL },
    fees: Fees.withOverrides(e.FEES),
    settlement: { delayMinutes: e.SETTLEMENT_DELAY_MINUTES },
    webhooks: new WebhookOptions(e.WEBHOOKS_RETRY_SCHEDULE_SECONDS, e.WEBHOOKS_TIMEOUT_SECONDS, e.WEBHOOKS_BATCH_SIZE, e.WEBHOOKS_ALLOW_PRIVATE_NETWORKS),
    virtualAccounts: { bankCode: e.VIRTUAL_ACCOUNTS_BANK_CODE, bankName: e.VIRTUAL_ACCOUNTS_BANK_NAME, currency: e.VIRTUAL_ACCOUNTS_CURRENCY },
    directDebits: { authorizationWindowHours: e.DIRECT_DEBIT_AUTHORIZATION_HOURS, currency: 'NGN' },
    rateLimits: { global: e.RATE_LIMIT_GLOBAL, financial: e.RATE_LIMIT_FINANCIAL, checkout: e.RATE_LIMIT_CHECKOUT },
    workers: {
      enabled: e.WORKERS_ENABLED,
      intervalSeconds: {
        ExpirePaymentsJob: e.WORKER_INTERVAL_EXPIRE_PAYMENTS,
        SettleBalancesJob: e.WORKER_INTERVAL_SETTLE_BALANCES,
        DeliverWebhooksJob: e.WORKER_INTERVAL_DELIVER_WEBHOOKS,
        DispatchTransfersJob: e.WORKER_INTERVAL_DISPATCH_TRANSFERS,
        ExpireMandatesJob: e.WORKER_INTERVAL_EXPIRE_MANDATES,
        DispatchDirectDebitsJob: e.WORKER_INTERVAL_DISPATCH_DIRECT_DEBITS,
      },
    },
  };
}
