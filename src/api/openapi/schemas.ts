/**
 * What the API returns, as Zod schemas: the source of the OpenAPI document's response schemas.
 * Each mirrors a DTO in `application/dtos.ts`. They are strict on purpose — `test/openapi.test.ts`
 * parses real responses with them, so a field added to, removed from or renamed in a DTO fails
 * the suite until the documentation says the same.
 */
import { z } from 'zod';
import { DirectDebitStatuses, MandateStatuses } from '../../domain/direct-debits.js';
import { PaymentStatuses } from '../../domain/payments.js';
import { TransferStatuses } from '../../domain/transfers.js';
import { VirtualAccountStatuses } from '../../domain/virtual-accounts.js';

const date = z.iso.datetime();
const id = z.uuid();
const minor = z.int().meta({ description: "Minor units of the currency (kobo, cents)." });
const currency = z.string().length(3).meta({ example: 'NGN' });
const strings = z.record(z.string(), z.string());
const oneOf = <T extends string>(values: readonly T[]) => z.enum(values as [T, ...T[]]);

export const Problem = z
  .object({
    title: z.string(),
    status: z.int(),
    detail: z.string().optional(),
    code: z.string().meta({ description: 'Stable and machine-readable, e.g. `insufficient_balance`. Branch on this, not on `title`.' }),
    errors: z.record(z.string(), z.array(z.string())).optional().meta({ description: 'Field-level messages, for `validation_failed`.' }),
    correlationId: z.string(),
  })
  .meta({ description: 'RFC 7807 problem details (`application/problem+json`).' });

export const Health = z.strictObject({ status: z.string(), timestamp: date });

export const Merchant = z.strictObject({ id, name: z.string(), email: z.string(), liveEnabled: z.boolean(), createdAt: date });

export const MerchantCreated = z.strictObject({
  merchant: Merchant,
  keys: z
    .strictObject({ testSecretKey: z.string(), testPublicKey: z.string(), liveSecretKey: z.string(), livePublicKey: z.string() })
    .meta({ description: 'Shown once: only hashes are stored.' }),
});

export const RolledKey = z.strictObject({ secretKey: z.string().meta({ description: 'Shown once.' }), mode: z.string(), createdAt: date });

export const Payment = z.strictObject({
  id,
  amount: minor,
  currency,
  reference: z.string(),
  description: z.string().nullable(),
  customerEmail: z.string(),
  callbackUrl: z.string().nullable(),
  metadata: strings.nullable(),
  status: oneOf(PaymentStatuses),
  checkoutUrl: z.string().meta({ description: 'Send the customer here to pay.' }),
  channel: z.string().nullable(),
  cardBrand: z.string().nullable(),
  cardLast4: z.string().nullable(),
  failureCode: z.string().nullable(),
  failureMessage: z.string().nullable(),
  expiresAt: date,
  paidAt: date.nullable(),
  fee: minor.nullable(),
  netAmount: minor.nullable(),
  amountRefunded: minor,
  settlementId: id.nullable(),
  createdAt: date,
  updatedAt: date,
});

export const CheckoutSession = z.strictObject({
  reference: z.string(),
  merchantName: z.string(),
  amount: minor,
  currency,
  description: z.string().nullable(),
  customerEmail: z.string(),
  status: oneOf(PaymentStatuses),
  testMode: z.boolean(),
  expiresAt: date,
  failureMessage: z.string().nullable(),
  redirectUrl: z.string().nullable(),
});

export const CheckoutResult = z.strictObject({ status: z.string(), message: z.string(), redirectUrl: z.string().nullable() });

export const Refund = z.strictObject({
  id,
  paymentId: id,
  amount: minor,
  currency,
  reason: z.string().nullable(),
  status: z.enum(['Pending', 'Processed', 'Failed']),
  failureReason: z.string().nullable(),
  createdAt: date,
  completedAt: date.nullable(),
});

export const Balance = z.strictObject({ currency, pending: minor, available: minor });

export const StatementLine = z.strictObject({
  entryId: id,
  kind: z.string().meta({ description: 'Charge, Settlement, Refund, VirtualAccountCredit, DirectDebit, Payout, …' }),
  sourceId: id,
  account: z.enum(['pending', 'available']),
  currency,
  amount: z.int(),
  balanceAfter: z.int().nullable(),
  createdAt: date,
});

export const Settlement = z.strictObject({
  id,
  currency,
  amount: minor,
  paymentCount: z.int(),
  creditCount: z.int(),
  debitCount: z.int(),
  createdAt: date,
});

export const Bank = z.strictObject({
  code: z.string(),
  name: z.string(),
  currency,
  type: z.enum(['commercial', 'microfinance', 'mobile_money']),
});

export const ResolvedAccount = z.strictObject({ bankCode: z.string(), bankName: z.string(), accountNumber: z.string(), accountName: z.string() });

export const Recipient = z.strictObject({
  id,
  currency,
  bankCode: z.string(),
  bankName: z.string(),
  accountNumber: z.string(),
  accountName: z.string(),
  createdAt: date,
});

export const Transfer = z.strictObject({
  id,
  recipientId: id,
  amount: minor,
  fee: minor,
  currency,
  reference: z.string(),
  reason: z.string().nullable(),
  status: oneOf(TransferStatuses),
  failureReason: z.string().nullable(),
  createdAt: date,
  completedAt: date.nullable(),
});

export const VirtualAccount = z.strictObject({
  id,
  accountReference: z.string(),
  customerName: z.string(),
  customerEmail: z.string().nullable(),
  accountName: z.string(),
  accountNumber: z.string(),
  bankCode: z.string(),
  bankName: z.string(),
  currency,
  status: oneOf(VirtualAccountStatuses),
  metadata: strings.nullable(),
  createdAt: date,
  updatedAt: date,
});

export const VirtualAccountCredit = z.strictObject({
  id,
  virtualAccountId: id,
  accountNumber: z.string(),
  accountReference: z.string(),
  amount: minor,
  fee: minor,
  netAmount: minor,
  currency,
  sessionId: z.string(),
  senderName: z.string().nullable(),
  senderAccountNumber: z.string().nullable(),
  senderBankName: z.string().nullable(),
  narration: z.string().nullable(),
  settlementId: id.nullable(),
  receivedAt: date,
});

export const Mandate = z.strictObject({
  id,
  code: z.string().meta({ description: "What the customer's bank knows the mandate by." }),
  reference: z.string(),
  status: oneOf(MandateStatuses),
  statusReason: z.string().nullable(),
  customerEmail: z.string(),
  accountName: z.string().meta({ description: "The account holder's name, from the bank." }),
  accountNumber: z.string(),
  bankCode: z.string(),
  bankName: z.string(),
  currency,
  maxAmount: minor.meta({ description: 'The most a single debit may take.' }),
  startsAt: date,
  endsAt: date.nullable(),
  description: z.string().nullable(),
  metadata: strings.nullable(),
  authorizationExpiresAt: date,
  authorizedAt: date.nullable(),
  cancelledAt: date.nullable(),
  cancelledBy: z.enum(['merchant', 'customer']).nullable(),
  createdAt: date,
  updatedAt: date,
});

export const DirectDebit = z.strictObject({
  id,
  mandateId: id,
  amount: minor,
  fee: minor.nullable(),
  netAmount: minor.nullable(),
  currency,
  reference: z.string(),
  narration: z.string().nullable(),
  status: oneOf(DirectDebitStatuses),
  failureCode: z.string().nullable(),
  failureMessage: z.string().nullable(),
  settlementId: id.nullable(),
  createdAt: date,
  completedAt: date.nullable(),
});

export const WebhookEndpoint = z.strictObject({ url: z.string(), createdAt: date, updatedAt: date, previousSecretExpiresAt: date.nullable() });

export const WebhookEndpointWithSecret = z.strictObject({
  endpoint: WebhookEndpoint,
  secret: z.string().nullable().meta({ description: 'The signing secret (`whsec_…`), shown only when it is created or rotated.' }),
});

export const Event = z.strictObject({
  id,
  type: z.string(),
  createdAt: date,
  payload: z.unknown().meta({ description: 'The exact body delivered: `{ id, type, createdAt, livemode, data }`.' }),
});

export const Delivery = z.strictObject({
  id,
  status: z.enum(['Pending', 'Succeeded', 'Failed']),
  attemptCount: z.int(),
  nextAttemptAt: date.nullable(),
  lastStatusCode: z.int().nullable(),
  lastError: z.string().nullable(),
  createdAt: date,
  completedAt: date.nullable(),
  attempts: z.array(
    z.strictObject({
      attemptNumber: z.int(),
      url: z.string(),
      startedAt: date,
      durationMs: z.int(),
      statusCode: z.int().nullable(),
      error: z.string().nullable(),
      responseBody: z.string().nullable(),
    }),
  ),
});

export const EventDetail = z.strictObject({ event: Event, deliveries: z.array(Delivery) });

export const AuditLog = z.strictObject({
  id,
  actorType: z.enum(['api_key', 'admin', 'anonymous']),
  actorId: id.nullable(),
  method: z.string(),
  route: z.string(),
  statusCode: z.int(),
  requestBody: z.string().nullable().meta({ description: 'Redacted JSON.' }),
  idempotencyKey: z.string().nullable(),
  ipAddress: z.string().nullable(),
  correlationId: z.string(),
  durationMs: z.int(),
  createdAt: date,
});

const mode = z.enum(['Test', 'Live']);
const stuckBase = { id, merchantId: id, mode, amount: minor, currency };

export const StuckPayment = z.strictObject({ ...stuckBase, reference: z.string(), processingSince: date });
export const StuckRefund = z.strictObject({ ...stuckBase, paymentId: id, createdAt: date });
export const StuckTransfer = z.strictObject({ ...stuckBase, reference: z.string(), processingSince: date });
export const StuckDirectDebit = z.strictObject({ ...stuckBase, mandateId: id, reference: z.string(), processingSince: date });

export const Reconciliation = z.strictObject({
  balanced: z.boolean(),
  accounts: z.array(
    z.strictObject({
      mode: z.string(),
      currency,
      account: z.string(),
      merchantId: id.nullable(),
      balance: z.int().meta({ description: 'Sum of the lines.' }),
      cachedBalance: z.int(),
    }),
  ),
  problems: z.array(z.string()),
});

/** `{ items, skip, take, total, hasMore }`, the shape of every list. */
export const page = <T extends z.ZodType>(item: T) =>
  z.strictObject({ items: z.array(item), skip: z.int(), take: z.int(), total: z.int(), hasMore: z.boolean() });

/** Named schemas, published under `components.schemas`. */
export const components = {
  Problem,
  Health,
  Merchant,
  MerchantCreated,
  RolledKey,
  Payment,
  CheckoutSession,
  CheckoutResult,
  Refund,
  Balance,
  StatementLine,
  Settlement,
  Bank,
  ResolvedAccount,
  Recipient,
  Transfer,
  VirtualAccount,
  VirtualAccountCredit,
  Mandate,
  DirectDebit,
  WebhookEndpoint,
  WebhookEndpointWithSecret,
  Event,
  EventDetail,
  Delivery,
  AuditLog,
  StuckPayment,
  StuckRefund,
  StuckTransfer,
  StuckDirectDebit,
  Reconciliation,
} as const;

export type ComponentName = keyof typeof components;
