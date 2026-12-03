/** The shapes the API returns. Field names and order match the .NET version's JSON. */
import type { AuditLog } from '../domain/audit.js';
import type { DirectDebit, Mandate } from '../domain/direct-debits.js';
import type { Settlement } from '../domain/ledger.js';
import type { Merchant } from '../domain/merchants.js';
import type { Payment } from '../domain/payments.js';
import type { Refund } from '../domain/refunds.js';
import type { Transfer, TransferRecipient } from '../domain/transfers.js';
import type { VirtualAccount, VirtualAccountCredit } from '../domain/virtual-accounts.js';
import type { WebhookAttempt, WebhookDelivery, WebhookEndpoint, WebhookEvent } from '../domain/webhooks.js';
import type { PaymentOptions } from './options.js';

export const merchantDto = (m: Merchant) => ({
  id: m.id,
  name: m.name,
  email: m.email,
  liveEnabled: m.liveEnabled,
  createdAt: m.createdAt,
});
export type MerchantDto = ReturnType<typeof merchantDto>;

/** Plaintext keys. Returned exactly once, at creation or roll. */
export interface MerchantKeysDto {
  testSecretKey: string;
  testPublicKey: string;
  liveSecretKey: string;
  livePublicKey: string;
}

export interface RolledKeyDto {
  secretKey: string;
  mode: string;
  createdAt: Date;
}

export const paymentDto = (p: Payment, options: PaymentOptions) => ({
  id: p.id,
  amount: p.amount,
  currency: p.currency,
  reference: p.reference,
  description: p.description,
  customerEmail: p.customerEmail,
  callbackUrl: p.callbackUrl,
  metadata: p.metadata,
  status: p.status,
  checkoutUrl: `${options.checkoutBaseUrl.replace(/\/+$/, '')}/checkout/${p.checkoutToken}`,
  channel: p.channel,
  cardBrand: p.cardBrand,
  cardLast4: p.cardLast4,
  failureCode: p.failureCode,
  failureMessage: p.failureMessage,
  expiresAt: p.expiresAt,
  paidAt: p.paidAt,
  fee: p.fee,
  netAmount: p.netAmount,
  amountRefunded: p.amountRefunded,
  settlementId: p.settlementId,
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});
export type PaymentDto = ReturnType<typeof paymentDto>;

export const refundDto = (r: Refund) => ({
  id: r.id,
  paymentId: r.paymentId,
  amount: r.amount,
  currency: r.currency,
  reason: r.reason,
  status: r.status,
  failureReason: r.failureReason,
  createdAt: r.createdAt,
  completedAt: r.completedAt,
});
export type RefundDto = ReturnType<typeof refundDto>;

export const recipientDto = (r: TransferRecipient) => ({
  id: r.id,
  currency: r.currency,
  bankCode: r.bankCode,
  bankName: r.bankName,
  accountNumber: r.accountNumber,
  accountName: r.accountName,
  createdAt: r.createdAt,
});

export const transferDto = (t: Transfer) => ({
  id: t.id,
  recipientId: t.recipientId,
  amount: t.amount,
  fee: t.fee,
  currency: t.currency,
  reference: t.reference,
  reason: t.reason,
  status: t.status,
  failureReason: t.failureReason,
  createdAt: t.createdAt,
  completedAt: t.completedAt,
});
export type TransferDto = ReturnType<typeof transferDto>;

export const virtualAccountDto = (a: VirtualAccount) => ({
  id: a.id,
  accountReference: a.accountReference,
  customerName: a.customerName,
  customerEmail: a.customerEmail,
  accountName: a.accountName,
  accountNumber: a.accountNumber,
  bankCode: a.bankCode,
  bankName: a.bankName,
  currency: a.currency,
  status: a.status,
  metadata: a.metadata,
  createdAt: a.createdAt,
  updatedAt: a.updatedAt,
});

export const virtualAccountCreditDto = (c: VirtualAccountCredit, a: VirtualAccount) => ({
  id: c.id,
  virtualAccountId: c.virtualAccountId,
  accountNumber: a.accountNumber,
  accountReference: a.accountReference,
  amount: c.amount,
  fee: c.fee,
  netAmount: c.netAmount,
  currency: c.currency,
  sessionId: c.sessionId,
  senderName: c.senderName,
  senderAccountNumber: c.senderAccountNumber,
  senderBankName: c.senderBankName,
  narration: c.narration,
  settlementId: c.settlementId,
  receivedAt: c.receivedAt,
});
export type VirtualAccountCreditDto = ReturnType<typeof virtualAccountCreditDto>;

export const mandateDto = (m: Mandate) => ({
  id: m.id,
  code: m.code,
  reference: m.reference,
  status: m.status,
  statusReason: m.statusReason,
  customerEmail: m.customerEmail,
  accountName: m.accountName,
  accountNumber: m.accountNumber,
  bankCode: m.bankCode,
  bankName: m.bankName,
  currency: m.currency,
  maxAmount: m.maxAmount,
  startsAt: m.startsAt,
  endsAt: m.endsAt,
  description: m.description,
  metadata: m.metadata,
  authorizationExpiresAt: m.authorizationExpiresAt,
  authorizedAt: m.authorizedAt,
  cancelledAt: m.cancelledAt,
  cancelledBy: m.cancelledBy,
  createdAt: m.createdAt,
  updatedAt: m.updatedAt,
});
export type MandateDto = ReturnType<typeof mandateDto>;

export const directDebitDto = (d: DirectDebit) => ({
  id: d.id,
  mandateId: d.mandateId,
  amount: d.amount,
  fee: d.fee,
  netAmount: d.netAmount,
  currency: d.currency,
  reference: d.reference,
  narration: d.narration,
  status: d.status,
  failureCode: d.failureCode,
  failureMessage: d.failureMessage,
  settlementId: d.settlementId,
  createdAt: d.createdAt,
  completedAt: d.completedAt,
});
export type DirectDebitDto = ReturnType<typeof directDebitDto>;

export const settlementDto = (s: Settlement) => ({
  id: s.id,
  currency: s.currency,
  amount: s.amount,
  paymentCount: s.paymentCount,
  creditCount: s.creditCount,
  debitCount: s.debitCount,
  createdAt: s.createdAt,
});

export const webhookEndpointDto = (e: WebhookEndpoint) => ({
  url: e.url,
  createdAt: e.createdAt,
  updatedAt: e.updatedAt,
  previousSecretExpiresAt: e.previousSecretExpiresAt,
});

export const webhookEventDto = (e: WebhookEvent) => ({
  id: e.id,
  type: e.type,
  createdAt: e.createdAt,
  payload: JSON.parse(e.payload) as unknown,
});

export const webhookDeliveryDto = (d: WebhookDelivery, attempts: WebhookAttempt[]) => ({
  id: d.id,
  status: d.status,
  attemptCount: d.attemptCount,
  nextAttemptAt: d.status === 'Pending' ? d.nextAttemptAt : null,
  lastStatusCode: d.lastStatusCode,
  lastError: d.lastError,
  createdAt: d.createdAt,
  completedAt: d.completedAt,
  attempts: attempts.map((a) => ({
    attemptNumber: a.attemptNumber,
    url: a.url,
    startedAt: a.startedAt,
    durationMs: a.durationMs,
    statusCode: a.statusCode,
    error: a.error,
    responseBody: a.responseBody,
  })),
});

export const auditLogDto = (a: AuditLog) => ({
  id: a.id,
  actorType: a.actorType,
  actorId: a.actorId,
  method: a.method,
  route: a.route,
  statusCode: a.statusCode,
  requestBody: a.requestBody,
  idempotencyKey: a.idempotencyKey,
  ipAddress: a.ipAddress,
  correlationId: a.correlationId,
  durationMs: a.durationMs,
  createdAt: a.createdAt,
});

/** The result of an idempotent create: a new resource, a replay of the original, or a refusal. */
export type IdempotentResult<T> =
  | { outcome: 'Created'; value: T }
  | { outcome: 'Replayed'; value: T }
  | { outcome: 'IdempotencyKeyReused' }
  | { outcome: 'ReferenceAlreadyUsed' };
