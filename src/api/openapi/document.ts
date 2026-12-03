/**
 * The OpenAPI 3.1 description of the API, built from the same Zod schemas the controllers
 * validate requests with, so a request schema cannot drift from what the API accepts. Response
 * schemas come from `schemas.ts`, checked against real responses by `test/openapi.test.ts`, which
 * also checks that every route Nest serves is listed here.
 *
 * Why not @nestjs/swagger: it reads DTO classes and decorator metadata, and this codebase has
 * neither (validation is Zod; `emitDecoratorMetadata` is off — see README).
 */
import { z } from 'zod';
import * as admin from '../admin/admin.module.js';
import * as account from '../account/account.module.js';
import * as balance from '../balance/balance.module.js';
import * as checkout from '../checkout/checkout.module.js';
import * as directDebits from '../direct-debits/direct-debits.module.js';
import * as payments from '../payments/payments.module.js';
import * as payouts from '../payouts/payouts.module.js';
import * as refunds from '../refunds/refunds.module.js';
import * as virtualAccounts from '../virtual-accounts/virtual-accounts.module.js';
import * as webhooks from '../webhooks/webhooks.module.js';
import { type ComponentName, components, page } from './schemas.js';

/** A response body: a named schema, a list page of one, an array of one, or none. */
export type Body = { ref: ComponentName } | { page: ComponentName } | { array: ComponentName } | { html: true } | null;

export interface Operation {
  method: 'get' | 'post' | 'put' | 'delete';
  /** OpenAPI style: `/api/payments/{id}`. */
  path: string;
  operationId: string;
  tag: Tag;
  summary: string;
  description?: string;
  auth: 'secret' | 'admin' | 'none';
  /** Requires an `Idempotency-Key` header. */
  idempotent?: boolean;
  body?: z.ZodType;
  /** The body may be omitted. */
  bodyOptional?: boolean;
  query?: z.ZodObject;
  /** Success responses by status. */
  responses: Record<number, { description: string; body: Body }>;
  /** Error statuses beyond the ones implied by auth, inputs and path parameters. */
  errors?: number[];
}

type Tag = (typeof tags)[number]['name'];

const tags = [
  { name: 'Payments', description: 'Card payments through the hosted checkout.' },
  { name: 'Checkout', description: "Called by the hosted checkout page in the customer's browser. The token in the URL is the only credential." },
  { name: 'Refunds', description: 'Returning money to the card a payment was made with.' },
  { name: 'Balance', description: 'Pending and available funds, every movement, and settlements.' },
  { name: 'Payouts', description: 'Bank lookup, saved recipients and transfers out of your available balance.' },
  { name: 'Virtual accounts', description: 'Dedicated account numbers your customers pay into by bank transfer.' },
  { name: 'Direct debit', description: "Mandates (a customer's authority to debit their bank account) and the debits taken under them." },
  { name: 'Webhooks', description: 'Your endpoint, and the events sent to it.' },
  { name: 'Account', description: 'Your own keys and audit trail.' },
  { name: 'Admin', description: 'For the platform operator (`ADMIN_API_KEY`).' },
  { name: 'Health', description: 'Liveness and readiness probes.' },
] as const;

const ok = (body: Body, description = 'OK') => ({ 200: { description, body } });
const created = (body: Body, description = 'Created') => ({ 201: { description, body } });
const accepted = (body: Body, description = 'Accepted: queued, with the outcome to follow by webhook.') => ({ 202: { description, body } });
const noContent = { 204: { description: 'Done.', body: null } };
const ref = (name: ComponentName): Body => ({ ref: name });
const pageOf = (name: ComponentName): Body => ({ page: name });
const arrayOf = (name: ComponentName): Body => ({ array: name });

export const operations: Operation[] = [
  // ------------------------------------------------------------------------------- payments
  {
    method: 'post', path: '/api/payments', operationId: 'createPayment', tag: 'Payments', auth: 'secret', idempotent: true,
    summary: 'Create a payment',
    description: 'Returns a `checkoutUrl` to send the customer to. Retrying with the same Idempotency-Key and body returns the original.',
    body: payments.createPaymentSchema, responses: created(ref('Payment')), errors: [409, 422],
  },
  { method: 'get', path: '/api/payments', operationId: 'listPayments', tag: 'Payments', auth: 'secret', summary: 'List payments', query: payments.listQuery, responses: ok(pageOf('Payment')) },
  {
    method: 'get', path: '/api/payments/verify/{reference}', operationId: 'verifyPayment', tag: 'Payments', auth: 'secret',
    summary: 'Verify a payment by your reference',
    description: 'Call this — not the customer\'s redirect — before fulfilling an order. Only `status: Succeeded` means you were paid.',
    responses: ok(ref('Payment')),
  },
  { method: 'get', path: '/api/payments/{id}', operationId: 'getPayment', tag: 'Payments', auth: 'secret', summary: 'Get a payment', responses: ok(ref('Payment')) },

  // ------------------------------------------------------------------------------- checkout
  { method: 'get', path: '/checkout/{token}', operationId: 'checkoutPage', tag: 'Checkout', auth: 'none', summary: 'The hosted payment page', responses: { 200: { description: 'The HTML page.', body: { html: true } } } },
  { method: 'get', path: '/api/checkout/{token}', operationId: 'getCheckout', tag: 'Checkout', auth: 'none', summary: 'What the checkout page shows', responses: ok(ref('CheckoutSession')) },
  {
    method: 'post', path: '/api/checkout/{token}/card', operationId: 'payWithCard', tag: 'Checkout', auth: 'none',
    summary: 'Pay by card',
    description: 'The card is passed to the processor and never stored. In test mode, `4242 4242 4242 4242` is approved and `4000 0000 0000 0002` declined.',
    body: checkout.cardSchema, responses: ok(ref('CheckoutResult')), errors: [409, 429],
  },
  { method: 'post', path: '/api/checkout/{token}/cancel', operationId: 'cancelCheckout', tag: 'Checkout', auth: 'none', summary: 'Cancel the payment', responses: ok(ref('CheckoutResult')), errors: [409, 429] },

  // -------------------------------------------------------------------------------- refunds
  {
    method: 'post', path: '/api/refunds', operationId: 'createRefund', tag: 'Refunds', auth: 'secret', idempotent: true,
    summary: 'Refund a payment',
    description: 'In full (omit `amount`) or in part. Taken from the pending balance first, then available. Fees are not returned.',
    body: refunds.createRefundSchema, responses: created(ref('Refund')), errors: [409, 422],
  },
  { method: 'get', path: '/api/refunds/{id}', operationId: 'getRefund', tag: 'Refunds', auth: 'secret', summary: 'Get a refund', responses: ok(ref('Refund')) },
  { method: 'get', path: '/api/refunds', operationId: 'listRefunds', tag: 'Refunds', auth: 'secret', summary: 'List refunds', query: refunds.listQuery, responses: ok(pageOf('Refund')) },

  // -------------------------------------------------------------------------------- balance
  { method: 'get', path: '/api/balance', operationId: 'getBalance', tag: 'Balance', auth: 'secret', summary: 'Pending and available balance, per currency', responses: ok(arrayOf('Balance')) },
  { method: 'get', path: '/api/balance/history', operationId: 'getBalanceHistory', tag: 'Balance', auth: 'secret', summary: 'Every movement, with the running balance', query: balance.historyQuery, responses: ok(pageOf('StatementLine')) },
  { method: 'get', path: '/api/settlements', operationId: 'listSettlements', tag: 'Balance', auth: 'secret', summary: 'Batches moved from pending to available', query: balance.pageOnly, responses: ok(pageOf('Settlement')) },

  // -------------------------------------------------------------------------------- payouts
  {
    method: 'get', path: '/api/banks', operationId: 'listBanks', tag: 'Payouts', auth: 'none',
    summary: 'List banks',
    description: 'Public: no key needed. Every bank you can pay out to or debit, with the `code` to use for it. `type` (`commercial`, `microfinance` or `mobile_money`) is inferred from the bank\'s name and may be wrong for a few.',
    query: payouts.banksQuery, responses: ok(arrayOf('Bank')),
  },
  { method: 'get', path: '/api/banks/resolve', operationId: 'resolveAccount', tag: 'Payouts', auth: 'secret', summary: 'Look up the name on a bank account', query: payouts.resolveQuery, responses: ok(ref('ResolvedAccount')) },
  { method: 'post', path: '/api/transfer-recipients', operationId: 'createRecipient', tag: 'Payouts', auth: 'secret', summary: 'Save a recipient', description: 'The account name comes from the bank.', body: payouts.createRecipientSchema, responses: created(ref('Recipient')) },
  { method: 'get', path: '/api/transfer-recipients', operationId: 'listRecipients', tag: 'Payouts', auth: 'secret', summary: 'List saved recipients', responses: ok(arrayOf('Recipient')) },
  { method: 'delete', path: '/api/transfer-recipients/{id}', operationId: 'deleteRecipient', tag: 'Payouts', auth: 'secret', summary: 'Remove a recipient', responses: noContent },
  {
    method: 'post', path: '/api/transfers', operationId: 'createTransfer', tag: 'Payouts', auth: 'secret', idempotent: true,
    summary: 'Pay out to a bank account',
    description: 'From your **available** balance, to a saved `recipientId` or to `bankCode` + `accountNumber`. The amount and fee are reserved now; the outcome arrives as `transfer.success` or `transfer.failed`.',
    body: payouts.createTransferSchema, responses: accepted(ref('Transfer')), errors: [409, 422],
  },
  { method: 'get', path: '/api/transfers/verify/{reference}', operationId: 'verifyTransfer', tag: 'Payouts', auth: 'secret', summary: 'Get a transfer by your reference', responses: ok(ref('Transfer')) },
  { method: 'get', path: '/api/transfers/{id}', operationId: 'getTransfer', tag: 'Payouts', auth: 'secret', summary: 'Get a transfer', responses: ok(ref('Transfer')) },
  { method: 'get', path: '/api/transfers', operationId: 'listTransfers', tag: 'Payouts', auth: 'secret', summary: 'List transfers', query: payouts.listQuery, responses: ok(pageOf('Transfer')) },

  // ----------------------------------------------------------------------- virtual accounts
  {
    method: 'post', path: '/api/virtual-accounts', operationId: 'createVirtualAccount', tag: 'Virtual accounts', auth: 'secret',
    summary: 'Issue an account number for a customer',
    description: 'Idempotent by `accountReference`: the same reference and customer returns the existing account (200); different details for a used reference is a 409.',
    body: virtualAccounts.createSchema,
    responses: { ...created(ref('VirtualAccount')), ...ok(ref('VirtualAccount'), 'The account already issued for this reference.') },
    errors: [409],
  },
  { method: 'get', path: '/api/virtual-accounts/by-reference/{accountReference}', operationId: 'getVirtualAccountByReference', tag: 'Virtual accounts', auth: 'secret', summary: 'Get an account by your reference', responses: ok(ref('VirtualAccount')) },
  { method: 'get', path: '/api/virtual-accounts/{id}', operationId: 'getVirtualAccount', tag: 'Virtual accounts', auth: 'secret', summary: 'Get an account', responses: ok(ref('VirtualAccount')) },
  { method: 'get', path: '/api/virtual-accounts', operationId: 'listVirtualAccounts', tag: 'Virtual accounts', auth: 'secret', summary: 'List accounts', query: virtualAccounts.listQuery, responses: ok(pageOf('VirtualAccount')) },
  { method: 'post', path: '/api/virtual-accounts/{id}/deactivate', operationId: 'deactivateVirtualAccount', tag: 'Virtual accounts', auth: 'secret', summary: 'Stop an account receiving money', responses: ok(ref('VirtualAccount')) },
  { method: 'post', path: '/api/virtual-accounts/{id}/reactivate', operationId: 'reactivateVirtualAccount', tag: 'Virtual accounts', auth: 'secret', summary: 'Let an account receive money again', responses: ok(ref('VirtualAccount')) },
  { method: 'get', path: '/api/virtual-accounts/{id}/credits', operationId: 'listAccountCredits', tag: 'Virtual accounts', auth: 'secret', summary: 'Transfers received on one account', query: virtualAccounts.pageOnly, responses: ok(pageOf('VirtualAccountCredit')) },
  {
    method: 'post', path: '/api/virtual-accounts/{id}/simulate-credit', operationId: 'simulateCredit', tag: 'Virtual accounts', auth: 'secret',
    summary: 'Simulate a bank transfer in (test mode only)',
    description: 'Behaves exactly as a real transfer. Reuse a `sessionId` to see a repeated bank notification credited once (200).',
    body: virtualAccounts.simulateCreditSchema,
    responses: { ...created(ref('VirtualAccountCredit')), ...ok(ref('VirtualAccountCredit'), 'A repeat of a session id already credited.') },
    errors: [409, 429],
  },
  { method: 'get', path: '/api/virtual-account-credits', operationId: 'listCredits', tag: 'Virtual accounts', auth: 'secret', summary: 'Every transfer received', query: virtualAccounts.creditsQuery, responses: ok(pageOf('VirtualAccountCredit')) },
  { method: 'get', path: '/api/virtual-account-credits/{id}', operationId: 'getCredit', tag: 'Virtual accounts', auth: 'secret', summary: 'Get a credit', responses: ok(ref('VirtualAccountCredit')) },

  // --------------------------------------------------------------------------- direct debit
  {
    method: 'post', path: '/api/mandates', operationId: 'createMandate', tag: 'Direct debit', auth: 'secret', idempotent: true,
    summary: 'Ask a customer to authorize debits',
    description: 'Up to `maxAmount` per debit, between `startsAt` and `endsAt`. The account name comes from the bank. The mandate is `Pending` until the customer authorizes it at their bank (`mandate.active`), and expires if they don\'t. In test mode, `0000000003` debits fail for insufficient funds and `0000000006` never get an answer.',
    body: directDebits.createMandateSchema, responses: created(ref('Mandate')), errors: [409, 422],
  },
  { method: 'get', path: '/api/mandates', operationId: 'listMandates', tag: 'Direct debit', auth: 'secret', summary: 'List mandates', query: directDebits.mandatesQuery, responses: ok(pageOf('Mandate')) },
  { method: 'get', path: '/api/mandates/by-reference/{reference}', operationId: 'getMandateByReference', tag: 'Direct debit', auth: 'secret', summary: 'Get a mandate by your reference', responses: ok(ref('Mandate')) },
  { method: 'get', path: '/api/mandates/{id}', operationId: 'getMandate', tag: 'Direct debit', auth: 'secret', summary: 'Get a mandate', responses: ok(ref('Mandate')) },
  {
    method: 'post', path: '/api/mandates/{id}/cancel', operationId: 'cancelMandate', tag: 'Direct debit', auth: 'secret',
    summary: 'Cancel a mandate',
    description: 'No further debits are accepted; ones already queued are refused at dispatch, unsent. Cancelling a cancelled mandate returns it unchanged.',
    body: directDebits.cancelSchema, bodyOptional: true, responses: ok(ref('Mandate')),
  },
  {
    method: 'post', path: '/api/mandates/{id}/simulate-authorization', operationId: 'simulateMandateAuthorization', tag: 'Direct debit', auth: 'secret',
    summary: 'Simulate the customer approving or declining (test mode only)',
    body: directDebits.simulateAuthorizationSchema, responses: ok(ref('Mandate')), errors: [409],
  },
  {
    method: 'post', path: '/api/direct-debits', operationId: 'createDirectDebit', tag: 'Direct debit', auth: 'secret', idempotent: true,
    summary: 'Debit a customer under an active mandate',
    description: 'Sent to the customer\'s bank asynchronously; the outcome arrives as `direct_debit.success` or `direct_debit.failed`. Refused with 409 `mandate_not_active`, `mandate_not_started`, `mandate_ended` or `amount_exceeds_mandate`.',
    body: directDebits.createDebitSchema, responses: accepted(ref('DirectDebit')), errors: [409, 422],
  },
  { method: 'get', path: '/api/direct-debits/verify/{reference}', operationId: 'verifyDirectDebit', tag: 'Direct debit', auth: 'secret', summary: 'Verify a debit by your reference', description: 'Only `status: Succeeded` means you were paid.', responses: ok(ref('DirectDebit')) },
  { method: 'get', path: '/api/direct-debits/{id}', operationId: 'getDirectDebit', tag: 'Direct debit', auth: 'secret', summary: 'Get a debit', responses: ok(ref('DirectDebit')) },
  { method: 'get', path: '/api/direct-debits', operationId: 'listDirectDebits', tag: 'Direct debit', auth: 'secret', summary: 'List debits', query: directDebits.debitsQuery, responses: ok(pageOf('DirectDebit')) },

  // ------------------------------------------------------------------------------- webhooks
  { method: 'get', path: '/api/webhooks/endpoint', operationId: 'getWebhookEndpoint', tag: 'Webhooks', auth: 'secret', summary: 'Get your endpoint', responses: ok(ref('WebhookEndpoint')) },
  {
    method: 'put', path: '/api/webhooks/endpoint', operationId: 'setWebhookEndpoint', tag: 'Webhooks', auth: 'secret',
    summary: 'Set your endpoint URL',
    description: 'https only. The first call creates the endpoint and returns its signing `secret` — the only time it is shown. Later calls change the URL and keep the secret.',
    body: webhooks.setEndpointSchema, responses: ok(ref('WebhookEndpointWithSecret')),
  },
  {
    method: 'post', path: '/api/webhooks/endpoint/rotate-secret', operationId: 'rotateWebhookSecret', tag: 'Webhooks', auth: 'secret',
    summary: 'Issue a new signing secret',
    description: 'For `graceHours` (0–168) deliveries are signed with both secrets.',
    query: webhooks.rotateQuery, responses: ok(ref('WebhookEndpointWithSecret')),
  },
  { method: 'delete', path: '/api/webhooks/endpoint', operationId: 'deleteWebhookEndpoint', tag: 'Webhooks', auth: 'secret', summary: 'Remove your endpoint', responses: noContent, errors: [404] },
  { method: 'get', path: '/api/events', operationId: 'listEvents', tag: 'Webhooks', auth: 'secret', summary: 'List events', query: webhooks.eventsQuery, responses: ok(pageOf('Event')) },
  { method: 'get', path: '/api/events/{id}', operationId: 'getEvent', tag: 'Webhooks', auth: 'secret', summary: 'An event, with every delivery and attempt', responses: ok(ref('EventDetail')) },
  { method: 'post', path: '/api/events/{id}/resend', operationId: 'resendEvent', tag: 'Webhooks', auth: 'secret', summary: 'Deliver an event again, now', responses: accepted(ref('Delivery'), 'Queued for delivery.'), errors: [409] },

  // -------------------------------------------------------------------------------- account
  { method: 'post', path: '/api/keys/roll', operationId: 'rollSecretKey', tag: 'Account', auth: 'secret', summary: 'Replace your secret key', description: 'The old key stops working immediately.', responses: ok(ref('RolledKey')) },
  { method: 'get', path: '/api/audit-logs', operationId: 'listMyAuditLogs', tag: 'Account', auth: 'secret', summary: 'Your audit trail', query: account.pageOnly, responses: ok(pageOf('AuditLog')) },

  // ---------------------------------------------------------------------------------- admin
  {
    method: 'post', path: '/api/admin/merchants', operationId: 'createMerchant', tag: 'Admin', auth: 'admin',
    summary: 'Onboard a merchant',
    description: 'Returns test and live key pairs. They are in this response and nowhere else.',
    body: admin.createMerchantSchema, responses: created(ref('MerchantCreated')),
  },
  { method: 'get', path: '/api/admin/merchants/{id}', operationId: 'getMerchant', tag: 'Admin', auth: 'admin', summary: 'Get a merchant', responses: ok(ref('Merchant')) },
  { method: 'post', path: '/api/admin/merchants/{id}/enable-live', operationId: 'enableLive', tag: 'Admin', auth: 'admin', summary: "Allow a merchant's live keys", responses: ok(ref('Merchant')) },
  { method: 'post', path: '/api/admin/merchants/{id}/keys/roll', operationId: 'rollMerchantKey', tag: 'Admin', auth: 'admin', summary: "Replace a merchant's secret key", query: admin.rollQuery, responses: ok(ref('RolledKey')) },
  { method: 'get', path: '/api/admin/payments/stuck', operationId: 'listStuckPayments', tag: 'Admin', auth: 'admin', summary: 'Payments the processor never answered', query: admin.stuckQuery, responses: ok(arrayOf('StuckPayment')) },
  { method: 'post', path: '/api/admin/payments/{id}/resolve', operationId: 'resolvePayment', tag: 'Admin', auth: 'admin', summary: 'Record a payment outcome confirmed out of band', body: admin.resolvePaymentSchema, responses: ok(ref('Payment')), errors: [409] },
  { method: 'get', path: '/api/admin/refunds/stuck', operationId: 'listStuckRefunds', tag: 'Admin', auth: 'admin', summary: 'Refunds the processor never answered', query: admin.stuckQuery, responses: ok(arrayOf('StuckRefund')) },
  { method: 'post', path: '/api/admin/refunds/{id}/resolve', operationId: 'resolveRefund', tag: 'Admin', auth: 'admin', summary: 'Record a refund outcome confirmed out of band', body: admin.resolveSchema, responses: ok(ref('Refund')), errors: [409] },
  { method: 'get', path: '/api/admin/transfers/stuck', operationId: 'listStuckTransfers', tag: 'Admin', auth: 'admin', summary: 'Transfers the bank never answered', query: admin.stuckQuery, responses: ok(arrayOf('StuckTransfer')) },
  { method: 'post', path: '/api/admin/transfers/{id}/resolve', operationId: 'resolveTransfer', tag: 'Admin', auth: 'admin', summary: 'Record a transfer outcome confirmed out of band', body: admin.resolveSchema, responses: ok(ref('Transfer')), errors: [409] },
  { method: 'get', path: '/api/admin/direct-debits/stuck', operationId: 'listStuckDirectDebits', tag: 'Admin', auth: 'admin', summary: 'Direct debits the bank never answered', query: admin.stuckQuery, responses: ok(arrayOf('StuckDirectDebit')) },
  { method: 'post', path: '/api/admin/direct-debits/{id}/resolve', operationId: 'resolveDirectDebit', tag: 'Admin', auth: 'admin', summary: 'Record a debit outcome confirmed out of band', body: admin.resolvePaymentSchema, responses: ok(ref('DirectDebit')), errors: [409] },
  { method: 'get', path: '/api/admin/ledger/reconciliation', operationId: 'reconcileLedger', tag: 'Admin', auth: 'admin', summary: "Check the ledger's invariants", responses: ok(ref('Reconciliation')) },
  {
    method: 'post', path: '/api/admin/inbound-transfers', operationId: 'recordInboundTransfer', tag: 'Admin', auth: 'admin',
    summary: 'Record a bank transfer into a virtual account',
    description: "The partner bank's notification. Idempotent by `sessionId`: a repeat is answered 200 with the original credit.",
    body: admin.inboundTransferSchema,
    responses: { ...created(ref('VirtualAccountCredit')), ...ok(ref('VirtualAccountCredit'), 'A repeat of a session id already credited.') },
    errors: [409],
  },
  {
    method: 'post', path: '/api/admin/mandate-notifications', operationId: 'recordMandateNotification', tag: 'Admin', auth: 'admin',
    summary: 'Record what the bank network says about a mandate',
    description: 'The customer `Authorized`, `Rejected` or `Cancelled` it. A repeat changes nothing.',
    body: admin.mandateNotificationSchema, responses: ok(ref('Mandate')), errors: [409],
  },
  { method: 'get', path: '/api/admin/audit-logs', operationId: 'listAuditLogs', tag: 'Admin', auth: 'admin', summary: 'The platform-wide audit trail', query: admin.auditQuery, responses: ok(pageOf('AuditLog')) },

  // --------------------------------------------------------------------------------- health
  { method: 'get', path: '/api/health', operationId: 'live', tag: 'Health', auth: 'none', summary: 'Liveness', responses: ok(ref('Health')) },
  {
    method: 'get', path: '/api/health/ready', operationId: 'ready', tag: 'Health', auth: 'none', summary: 'Readiness: the database is reachable',
    responses: { ...ok(ref('Health')), 503: { description: 'The database is unreachable.', body: ref('Health') } },
  },
];

/** The Zod schema a documented response body must satisfy (used by the drift test). */
export function responseSchema(body: Body): z.ZodType | null {
  if (body === null || 'html' in body) return null;
  if ('ref' in body) return components[body.ref];
  if ('page' in body) return page(components[body.page]);
  return z.array(components[body.array]);
}

// ---------------------------------------------------------------------------------------
// The document
// ---------------------------------------------------------------------------------------

type Json = Record<string, unknown>;

const refTo = (name: ComponentName) => ({ $ref: `#/components/schemas/${name}` });

function bodyJson(body: Exclude<Body, null | { html: true }>): Json {
  if ('ref' in body) return refTo(body.ref);
  if ('page' in body)
    return {
      type: 'object',
      properties: {
        items: { type: 'array', items: refTo(body.page) },
        skip: { type: 'integer' },
        take: { type: 'integer' },
        total: { type: 'integer' },
        hasMore: { type: 'boolean' },
      },
      required: ['items', 'skip', 'take', 'total', 'hasMore'],
    };
  return { type: 'array', items: refTo(body.array) };
}

/** A request schema as JSON Schema: what the caller sends, before any transforms. */
function inputJson(schema: z.ZodType): Json {
  const { $schema: _, ...json } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Json;
  return json;
}

function queryParameters(query: z.ZodObject): Json[] {
  const json = inputJson(query) as { properties?: Record<string, Json>; required?: string[] };
  return Object.entries(json.properties ?? {}).map(([name, schema]) => {
    const { description, ...rest } = schema;
    return { name, in: 'query', required: json.required?.includes(name) ?? false, ...(description !== undefined && { description }), schema: rest };
  });
}

function pathParameters(path: string): Json[] {
  return [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
    name,
    in: 'path',
    required: true,
    schema:
      name === 'id'
        ? { type: 'string', format: 'uuid' }
        : name === 'token'
          ? { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$', description: 'The last segment of a payment\'s `checkoutUrl`.' }
          : { type: 'string' },
  }));
}

const problem = (description: string) => ({ description, content: { 'application/problem+json': { schema: refTo('Problem') } } });

/** The error statuses an operation documents: those implied by its auth, inputs and path, and its own. */
export function errorStatuses(op: Operation): number[] {
  return Object.keys(errorResponses(op)).map(Number);
}

function errorResponses(op: Operation): Record<number, Json> {
  const errors: Record<number, Json> = {};
  // Any request can break a domain rule (400 with a `code`), not only one with a body.
  errors[400] = problem('Invalid request: `validation_failed` with field errors, or a rule the request breaks.');
  if (op.auth !== 'none') errors[401] = problem(op.auth === 'admin' ? 'Missing or wrong admin key.' : 'Missing or invalid API key.');
  if (op.auth === 'secret') errors[403] = problem('A publishable key (pk_…) was used; this needs a secret key.');
  if (op.path.includes('{') || op.method === 'get') errors[404] = problem('Not found — or it belongs to another merchant or mode.');
  for (const status of op.errors ?? []) errors[status] = problem(errorDescriptions[status] ?? 'Error.');
  return errors;
}

const errorDescriptions: Record<number, string> = {
  404: 'Not found.',
  409: 'Conflicts with the current state (e.g. `insufficient_balance`, `reference_already_used`). See `code`.',
  422: 'The Idempotency-Key was already used with a different body (`idempotency_key_reused`).',
  429: 'Rate limited. Retry after the `Retry-After` header.',
};

function operationJson(op: Operation): Json {
  const parameters = [
    ...pathParameters(op.path),
    ...(op.query ? queryParameters(op.query) : []),
    ...(op.idempotent
      ? [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            description: 'Your unique key for this request (1–255 characters). Retrying with the same key and body returns the original.',
            schema: { type: 'string', minLength: 1, maxLength: 255 },
          },
        ]
      : []),
  ];

  const responses: Json = {};
  for (const [status, { description, body }] of Object.entries(op.responses)) {
    const headers = op.idempotent ? { 'Idempotent-Replayed': { description: '`true` when this is the original response, replayed.', schema: { type: 'string' } } } : undefined;
    responses[status] =
      body === null
        ? { description }
        : 'html' in body
          ? { description, content: { 'text/html': { schema: { type: 'string' } } } }
          : { description, ...(headers && { headers }), content: { 'application/json': { schema: bodyJson(body) } } };
  }
  Object.assign(responses, errorResponses(op));

  return {
    operationId: op.operationId,
    tags: [op.tag],
    summary: op.summary,
    ...(op.description && { description: op.description }),
    security: op.auth === 'secret' ? [{ secretKey: [] }] : op.auth === 'admin' ? [{ adminKey: [] }] : [],
    ...(parameters.length > 0 && { parameters }),
    ...(op.body && { requestBody: { required: !op.bodyOptional, content: { 'application/json': { schema: inputJson(op.body) } } } }),
    responses,
  };
}

/** Response schemas as JSON Schema, with references between them kept as `$ref`s. */
function componentSchemas(): Json {
  const registry = z.registry<{ id: string }>();
  for (const [name, schema] of Object.entries(components)) registry.add(schema, { id: name });
  const { schemas } = z.toJSONSchema(registry, { io: 'output', unrepresentable: 'any', uri: (id) => `#/components/schemas/${id}` });
  // `$schema` and `$id` describe a standalone JSON Schema document; inside OpenAPI they are noise.
  return Object.fromEntries(Object.entries(schemas).map(([name, { $schema: _, $id: __, ...json }]) => [name, json]));
}

const description = `
A payment gateway: card payments through a hosted checkout, virtual accounts paid into by bank
transfer, direct debit from customers' bank accounts, payouts, refunds and signed webhooks.

**Authentication.** Merchant endpoints take your secret key: \`Authorization: Bearer sk_test_…\`
(click **Authorize**). A test key only ever sees test data. Operator endpoints take the admin key.
To get keys locally, call \`POST /api/admin/merchants\` with the admin key from \`.env\`.

**Money** is an integer in the currency's minor unit: \`150000\` is NGN 1,500.00.

**Idempotency.** Calls that move money require an \`Idempotency-Key\` header. A retry with the
same key and body returns the original (\`Idempotent-Replayed: true\`); the same key with a
different body is a 422.

**Errors** are RFC 7807 problem details with a stable \`code\` and the request's
\`correlationId\` (send your own as \`X-Correlation-Id\`).

**Webhooks** are signed: \`Instantly-Signature: t=<unix>,v1=<hex>\`, where each \`v1\` is
HMAC-SHA256(secret, "{t}.{raw body}"). Treat the event \`id\` as an idempotency key.

**Test mode.** Cards: \`4242 4242 4242 4242\` approved, \`4000 0000 0000 0002\` declined.
Bank accounts: \`0000000000\` does not exist, \`0000000002\` is closed, \`0000000003\` has
insufficient funds for debits; any other 10 digits works.
`.trim();

export function buildOpenApiDocument(): Json {
  const paths: Record<string, Json> = {};
  for (const op of operations) (paths[op.path] ??= {})[op.method] = operationJson(op);

  return {
    openapi: '3.1.0',
    info: { title: 'Instantly gateway API', version: '1.0.0', description },
    servers: [{ url: '/', description: 'This server' }],
    tags,
    paths,
    components: {
      securitySchemes: {
        secretKey: { type: 'http', scheme: 'bearer', description: 'Your secret key: `sk_test_…` or `sk_live_…`.' },
        adminKey: { type: 'http', scheme: 'bearer', description: 'The operator key (`ADMIN_API_KEY`).' },
      },
      schemas: componentSchemas(),
    },
  };
}
