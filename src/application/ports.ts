/**
 * What the application layer needs from the outside world. Infrastructure implements these;
 * nothing in `application/` imports Prisma, HTTP or the filesystem.
 */
import type { AuditLog } from '../domain/audit.js';
import type { Mode } from '../domain/common.js';
import type { DirectDebit, DirectDebitStatus, Mandate, MandateStatus } from '../domain/direct-debits.js';
import type { LedgerAccount, LedgerAccountKey, LedgerEntry, Settlement } from '../domain/ledger.js';
import type { ApiKey, ApiKeyKind, Merchant } from '../domain/merchants.js';
import type { Payment, PaymentStatus } from '../domain/payments.js';
import type { Refund } from '../domain/refunds.js';
import type { Transfer, TransferRecipient, TransferStatus } from '../domain/transfers.js';
import type { VirtualAccount, VirtualAccountCredit, VirtualAccountStatus } from '../domain/virtual-accounts.js';
import type { WebhookAttempt, WebhookDelivery, WebhookEndpoint, WebhookEvent } from '../domain/webhooks.js';
import type { CardDetails } from './card-details.js';
import type { PageRequest } from './paging.js';

/** The application's clock. Tests substitute one they can move forward. */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/**
 * The merchant and mode the current request was authenticated as. Every merchant-facing query
 * and command scopes itself by these two values; nothing else decides tenancy.
 */
export interface MerchantContext {
  readonly merchantId: string;
  readonly mode: Mode;
  readonly apiKeyId: string;
}

/** Structured logging, pino-style: context object first, then the message. */
export interface Logger {
  info(context: object, message: string): void;
  warn(context: object, message: string): void;
  error(context: object, message: string): void;
}

/** One pass of a background job. A worker calls it on a timer; tests call it directly. */
export interface RecurringJob {
  readonly name: string;
  /** Runs one pass and returns how many items it processed. */
  runOnce(): Promise<number>;
}

// ---------------------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------------------

export interface UnitOfWork {
  /**
   * Runs `operation` inside a database transaction and commits it if the operation returns
   * normally. Row locks taken inside (`SELECT … FOR UPDATE`) are held until then. Any
   * exception rolls the whole thing back. Repositories used inside `operation` join the
   * transaction automatically; a nested call simply runs inside the outer one.
   */
  inTransaction<T>(operation: () => Promise<T>): Promise<T>;
}

/**
 * A write was rejected by a unique index — typically a concurrent request that inserted the
 * same idempotency key first. Callers re-read to find out which, rather than parsing
 * constraint names.
 */
export class UniqueConstraintError extends Error {
  constructor(
    readonly target: string | null,
    options?: { cause?: unknown },
  ) {
    super(`Unique constraint${target ? ` '${target}'` : ''} was violated.`, options);
    this.name = 'UniqueConstraintError';
  }
}

// ---------------------------------------------------------------------------------------
// External systems
// ---------------------------------------------------------------------------------------

export type ChargeOutcome = 'Approved' | 'Declined';

export interface ChargeResult {
  outcome: ChargeOutcome;
  processorReference: string;
  declineCode: string | null;
  declineMessage: string | null;
}

export const ChargeResults = {
  approved: (processorReference: string): ChargeResult => ({
    outcome: 'Approved',
    processorReference,
    declineCode: null,
    declineMessage: null,
  }),
  declined: (processorReference: string, code: string, message: string): ChargeResult => ({
    outcome: 'Declined',
    processorReference,
    declineCode: code,
    declineMessage: message,
  }),
};

export interface ChargeRequest {
  paymentId: string;
  mode: Mode;
  amount: number;
  currency: string;
  card: CardDetails;
}

export interface RefundRequest {
  refundId: string;
  paymentId: string;
  mode: Mode;
  amount: number;
  currency: string;
  cardLast4: string | null;
}

/**
 * The card acquirer. A returned result is definitive. A thrown exception is *ambiguous* — the
 * charge may or may not have gone through — so the payment is left in Processing for
 * reconciliation rather than being marked failed.
 */
export interface PaymentProcessor {
  chargeCard(request: ChargeRequest): Promise<ChargeResult>;
  /** Returns money to the card a payment was made with. Same contract: a thrown exception is ambiguous. */
  refund(request: RefundRequest): Promise<ChargeResult>;
}

export const BankTypes = {
  Commercial: 'commercial',
  Microfinance: 'microfinance',
  MobileMoney: 'mobile_money',
} as const;

/** `type` is one of `BankTypes`. Wallet apps' users bank with all three. */
export interface Bank {
  code: string;
  name: string;
  currency: string;
  type: string;
}

/** Who owns an account, by asking the bank network. */
export interface AccountNameLookup {
  /** The account holder's name, or null if the bank has no such account. */
  resolveAccountName(mode: Mode, bankCode: string, accountNumber: string): Promise<string | null>;
}

/** The banking network's directory: which banks exist and who owns an account. */
export interface BankDirectory extends AccountNameLookup {
  listBanks(currency: string): Promise<Bank[]>;
}

export interface PayoutRequest {
  transferId: string;
  mode: Mode;
  amount: number;
  currency: string;
  bankCode: string;
  accountNumber: string;
  accountName: string;
  reference: string;
}

/**
 * Sends money to bank accounts. A returned result is definitive; a thrown exception is
 * ambiguous (the bank may have paid) and leaves the transfer in Processing.
 */
export interface PayoutProcessor {
  send(request: PayoutRequest): Promise<ChargeResult>;
}

export interface DebitRequest {
  directDebitId: string;
  mode: Mode;
  amount: number;
  currency: string;
  /** The mandate the customer authorized, by the code their bank knows it by. */
  mandateCode: string;
  bankCode: string;
  accountNumber: string;
  accountName: string;
  reference: string;
  narration: string | null;
}

/**
 * Pulls money from a customer's bank account under a mandate they authorized (in Nigeria,
 * NIBSS direct debit). A returned result is definitive; a thrown exception is ambiguous (the
 * customer may have been debited) and leaves the debit in Processing.
 */
export interface DirectDebitProcessor {
  debit(request: DebitRequest): Promise<ChargeResult>;
}

export interface WebhookSendResult {
  statusCode: number | null;
  error: string | null;
  responseBody: string | null;
  durationMs: number;
}

export const sendSucceeded = (r: WebhookSendResult): boolean => r.statusCode != null && r.statusCode >= 200 && r.statusCode < 300;

/** Makes the HTTP request for one webhook attempt. Never throws for a delivery failure. */
export interface WebhookSender {
  send(url: string, body: string, headers: Record<string, string>): Promise<WebhookSendResult>;
}

/** Whether the service can do its job right now (for a readiness probe). */
export interface ReadinessProbe {
  isReady(): Promise<boolean>;
}

// ---------------------------------------------------------------------------------------
// Repositories
//
// "Lock" methods take a row lock (`SELECT … FOR UPDATE`) held until the surrounding
// transaction ends, and return the row as it is *after* the lock is granted. Every state
// change goes through one, and the status is checked only after the lock is held. They must
// be called inside `UnitOfWork.inTransaction`.
// ---------------------------------------------------------------------------------------

export type Page<T> = { items: T[]; total: number };

export interface MerchantRepository {
  add(merchant: Merchant): Promise<void>;
  update(merchant: Merchant): Promise<void>;
  getById(id: string): Promise<Merchant | null>;
}

export interface ApiKeyRepository {
  add(key: ApiKey): Promise<void>;
  /** Finds an unrevoked key by its hash, together with the merchant that owns it. */
  findActiveByHash(keyHash: string): Promise<{ key: ApiKey; merchant: Merchant } | null>;
  /** Revokes every active key of this kind for the merchant in `mode`. */
  revokeActive(merchantId: string, mode: Mode, kind: ApiKeyKind, now: Date): Promise<number>;
}

export interface PaymentFilter {
  status?: PaymentStatus | undefined;
  createdFrom?: Date | undefined;
  createdTo?: Date | undefined;
}

export type SettlementGroup = { merchantId: string; mode: Mode; currency: string };

export interface PaymentRepository {
  getById(merchantId: string, mode: Mode, id: string): Promise<Payment | null>;
  getByCheckoutToken(checkoutToken: string): Promise<Payment | null>;
  getByReference(merchantId: string, mode: Mode, reference: string): Promise<Payment | null>;
  getByIdempotencyKey(merchantId: string, mode: Mode, idempotencyKey: string): Promise<Payment | null>;
  list(merchantId: string, mode: Mode, filter: PaymentFilter, page: PageRequest): Promise<Page<Payment>>;
  lockById(id: string): Promise<Payment | null>;
  lockByCheckoutToken(checkoutToken: string): Promise<Payment | null>;
  /**
   * Persists a new payment. Throws `UniqueConstraintError` if the merchant already has a
   * payment in this mode with the same idempotency key or reference. Both checks are unique
   * indexes, so they hold under concurrent requests.
   */
  add(payment: Payment): Promise<void>;
  update(payment: Payment): Promise<void>;
  /** Payments in Processing since `updatedBefore` or earlier, across all merchants. */
  listProcessing(updatedBefore: Date, take: number): Promise<Payment[]>;
  /** Distinct groups that have unsettled payments paid at or before `paidBefore`. */
  findSettlementGroups(paidBefore: Date, take: number): Promise<SettlementGroup[]>;
  /** Locks up to `take` of a group's settleable payments with `FOR UPDATE SKIP LOCKED`. */
  claimSettleable(group: SettlementGroup, paidBefore: Date, take: number): Promise<Payment[]>;
  /**
   * Moves up to `batchSize` pending payments whose expiry has passed to Expired in a single
   * conditional UPDATE. A payment the customer is paying at that moment has already left
   * Pending, so it cannot be expired from under them.
   */
  expireDue(now: Date, batchSize: number): Promise<number>;
}

export interface RefundRepository {
  add(refund: Refund): Promise<void>;
  update(refund: Refund): Promise<void>;
  getById(merchantId: string, mode: Mode, id: string): Promise<Refund | null>;
  /** Unscoped read — for internal use, never with a merchant-supplied id. */
  find(id: string): Promise<Refund | null>;
  getByIdempotencyKey(merchantId: string, mode: Mode, idempotencyKey: string): Promise<Refund | null>;
  lockById(id: string): Promise<Refund | null>;
  list(merchantId: string, mode: Mode, paymentId: string | undefined, page: PageRequest): Promise<Page<Refund>>;
  listPending(createdBefore: Date, take: number): Promise<Refund[]>;
}

export interface TransferRepository {
  addRecipient(recipient: TransferRecipient): Promise<void>;
  updateRecipient(recipient: TransferRecipient): Promise<void>;
  add(transfer: Transfer): Promise<void>;
  update(transfer: Transfer): Promise<void>;
  getRecipient(merchantId: string, mode: Mode, id: string): Promise<TransferRecipient | null>;
  findRecipient(id: string): Promise<TransferRecipient | null>;
  /** The merchant's active recipient for this bank account, if one is saved. */
  findActiveRecipient(merchantId: string, mode: Mode, bankCode: string, accountNumber: string): Promise<TransferRecipient | null>;
  listRecipients(merchantId: string, mode: Mode): Promise<TransferRecipient[]>;
  get(merchantId: string, mode: Mode, id: string): Promise<Transfer | null>;
  getByReference(merchantId: string, mode: Mode, reference: string): Promise<Transfer | null>;
  getByIdempotencyKey(merchantId: string, mode: Mode, idempotencyKey: string): Promise<Transfer | null>;
  list(merchantId: string, mode: Mode, status: TransferStatus | undefined, page: PageRequest): Promise<Page<Transfer>>;
  lock(id: string): Promise<Transfer | null>;
  /** Locks up to `take` Pending transfers with `FOR UPDATE SKIP LOCKED`, oldest first. */
  claimPending(take: number): Promise<Transfer[]>;
  listProcessing(updatedBefore: Date, take: number): Promise<Transfer[]>;
}

export type CreditWithAccount = { credit: VirtualAccountCredit; account: VirtualAccount };

export interface VirtualAccountRepository {
  add(account: VirtualAccount): Promise<void>;
  update(account: VirtualAccount): Promise<void>;
  addCredit(credit: VirtualAccountCredit): Promise<void>;
  updateCredit(credit: VirtualAccountCredit): Promise<void>;
  get(merchantId: string, mode: Mode, id: string): Promise<VirtualAccount | null>;
  getByReference(merchantId: string, mode: Mode, accountReference: string): Promise<VirtualAccount | null>;
  /** Unscoped: inbound transfers arrive addressed to an account number, not a merchant. */
  findByAccountNumber(accountNumber: string): Promise<VirtualAccount | null>;
  list(merchantId: string, mode: Mode, status: VirtualAccountStatus | undefined, page: PageRequest): Promise<Page<VirtualAccount>>;
  getCredit(merchantId: string, mode: Mode, id: string): Promise<CreditWithAccount | null>;
  getCreditBySessionId(mode: Mode, sessionId: string): Promise<VirtualAccountCredit | null>;
  listCredits(merchantId: string, mode: Mode, virtualAccountId: string | undefined, page: PageRequest): Promise<Page<CreditWithAccount>>;
  findSettlementGroups(receivedBefore: Date, take: number): Promise<SettlementGroup[]>;
  claimSettleableCredits(group: SettlementGroup, receivedBefore: Date, take: number): Promise<VirtualAccountCredit[]>;
}

export interface DirectDebitFilter {
  mandateId?: string | undefined;
  status?: DirectDebitStatus | undefined;
}

export interface DirectDebitRepository {
  addMandate(mandate: Mandate): Promise<void>;
  updateMandate(mandate: Mandate): Promise<void>;
  getMandate(merchantId: string, mode: Mode, id: string): Promise<Mandate | null>;
  getMandateByReference(merchantId: string, mode: Mode, reference: string): Promise<Mandate | null>;
  getMandateByIdempotencyKey(merchantId: string, mode: Mode, idempotencyKey: string): Promise<Mandate | null>;
  /** Unscoped read — for internal use, never with a merchant-supplied id. */
  findMandate(id: string): Promise<Mandate | null>;
  /** Unscoped: the bank network reports authorizations by mandate code, not by merchant. */
  findMandateByCode(code: string): Promise<Mandate | null>;
  lockMandate(id: string): Promise<Mandate | null>;
  listMandates(merchantId: string, mode: Mode, status: MandateStatus | undefined, page: PageRequest): Promise<Page<Mandate>>;
  /**
   * Moves up to `batchSize` Pending mandates whose authorization window has passed to Expired
   * in a single conditional UPDATE. One authorized at that moment has already left Pending.
   */
  expireDueMandates(now: Date, batchSize: number): Promise<number>;

  /** Throws `UniqueConstraintError` for a repeated idempotency key or reference. */
  add(debit: DirectDebit): Promise<void>;
  update(debit: DirectDebit): Promise<void>;
  get(merchantId: string, mode: Mode, id: string): Promise<DirectDebit | null>;
  getByReference(merchantId: string, mode: Mode, reference: string): Promise<DirectDebit | null>;
  getByIdempotencyKey(merchantId: string, mode: Mode, idempotencyKey: string): Promise<DirectDebit | null>;
  list(merchantId: string, mode: Mode, filter: DirectDebitFilter, page: PageRequest): Promise<Page<DirectDebit>>;
  lock(id: string): Promise<DirectDebit | null>;
  /** Locks up to `take` Pending debits with `FOR UPDATE SKIP LOCKED`, oldest first. */
  claimPending(take: number): Promise<DirectDebit[]>;
  listProcessing(updatedBefore: Date, take: number): Promise<DirectDebit[]>;
  /** Distinct groups that have unsettled debits completed at or before `completedBefore`. */
  findSettlementGroups(completedBefore: Date, take: number): Promise<SettlementGroup[]>;
  claimSettleable(group: SettlementGroup, completedBefore: Date, take: number): Promise<DirectDebit[]>;
}

export interface StatementLine {
  entryId: string;
  kind: string;
  sourceId: string;
  account: 'pending' | 'available';
  currency: string;
  amount: number;
  balanceAfter: number | null;
  createdAt: Date;
}

export interface LedgerSummaryRow {
  mode: string;
  currency: string;
  account: string;
  merchantId: string | null;
  balance: number;
  cachedBalance: number;
}

export interface LedgerRepository {
  /**
   * Opens any of `keys` that don't exist yet and loads them all. Merchant accounts are
   * row-locked (`FOR UPDATE`, ordered by id so two postings can't deadlock) because their
   * balances are checked and updated; platform accounts are only read. All keys must share one
   * merchant, mode and currency.
   */
  lockAccounts(keys: LedgerAccountKey[]): Promise<Map<string, LedgerAccount>>;
  /** Inserts the entry and its lines, and saves the new balances of the merchant accounts it touched. */
  addEntry(entry: LedgerEntry, accounts: LedgerAccount[]): Promise<void>;
  addSettlement(settlement: Settlement): Promise<void>;
  getMerchantAccounts(merchantId: string, mode: Mode): Promise<LedgerAccount[]>;
  listStatement(merchantId: string, mode: Mode, currency: string | undefined, page: PageRequest): Promise<Page<StatementLine>>;
  /** Every account's balance as the sum of its lines, for reconciliation. */
  summarize(): Promise<LedgerSummaryRow[]>;
  listSettlements(merchantId: string, mode: Mode, page: PageRequest): Promise<Page<Settlement>>;
}

export type DeliveryWithAttempts = { delivery: WebhookDelivery; attempts: WebhookAttempt[] };

export interface WebhookRepository {
  getEndpoint(merchantId: string, mode: Mode): Promise<WebhookEndpoint | null>;
  getEndpointById(endpointId: string): Promise<WebhookEndpoint | null>;
  addEndpoint(endpoint: WebhookEndpoint): Promise<void>;
  updateEndpoint(endpoint: WebhookEndpoint): Promise<void>;
  removeEndpoint(endpointId: string): Promise<void>;
  addEvent(event: WebhookEvent): Promise<void>;
  addDelivery(delivery: WebhookDelivery): Promise<void>;
  updateDelivery(delivery: WebhookDelivery): Promise<void>;
  addAttempt(attempt: WebhookAttempt): Promise<void>;
  getEvent(merchantId: string, mode: Mode, eventId: string): Promise<WebhookEvent | null>;
  getEventById(eventId: string): Promise<WebhookEvent | null>;
  listEvents(merchantId: string, mode: Mode, type: string | undefined, page: PageRequest): Promise<Page<WebhookEvent>>;
  getDeliveries(eventId: string): Promise<DeliveryWithAttempts[]>;
  /** Leases up to `take` due deliveries (`FOR UPDATE SKIP LOCKED`) and saves the lease. */
  leaseDue(now: Date, take: number, leaseToken: string, leaseExpiresAt: Date): Promise<WebhookDelivery[]>;
  lockDelivery(deliveryId: string): Promise<WebhookDelivery | null>;
  /** Gives up on every undelivered delivery to an endpoint that is being removed. */
  abandonPending(endpointId: string, reason: string, now: Date): Promise<void>;
}

export interface AuditLogRepository {
  add(log: AuditLog): Promise<void>;
  list(merchantId: string | undefined, mode: Mode | undefined, page: PageRequest): Promise<Page<AuditLog>>;
}

export interface Repositories {
  merchants: MerchantRepository;
  apiKeys: ApiKeyRepository;
  payments: PaymentRepository;
  refunds: RefundRepository;
  transfers: TransferRepository;
  virtualAccounts: VirtualAccountRepository;
  directDebits: DirectDebitRepository;
  ledger: LedgerRepository;
  webhooks: WebhookRepository;
  auditLogs: AuditLogRepository;
}
