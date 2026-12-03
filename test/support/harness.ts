import type { INestApplication } from '@nestjs/common';
import { pino } from 'pino';
import request from 'supertest';
import { inject } from 'vitest';
import { expect } from 'vitest';
import { createApp } from '../../src/api/create-app.js';
import type {
  ChargeResult,
  Clock,
  DebitRequest,
  DirectDebitProcessor,
  PayoutProcessor,
  PayoutRequest,
  WebhookSendResult,
  WebhookSender,
} from '../../src/application/ports.js';
import { loadConfig } from '../../src/config.js';
import { type Container, createContainer } from '../../src/container.js';
import { SimulatedBankNetwork } from '../../src/infrastructure/simulators.js';

export const AdminKey = 'test-admin-key-0123456789abcdef0123456789';

/** A clock tests move forward. Starts at the real current time. */
export class TestClock implements Clock {
  private t = Date.now();
  now = () => new Date(this.t);
  advance(ms: number) {
    this.t += ms;
  }
}

export interface ReceivedWebhook {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * Stands in for every merchant's webhook server, so deliveries never leave the process. Give
 * each test its own URL (`newUrl`) and filter by it.
 */
export class WebhookReceiver implements WebhookSender {
  private readonly received: ReceivedWebhook[] = [];
  private readonly responses = new Map<string, number>();

  static newUrl = () => `https://${crypto.randomUUID().replaceAll('-', '')}.merchant.example/webhooks`;

  receivedAt = (url: string) => this.received.filter((r) => r.url === url);

  /** Makes every request to `url` get `status` until changed. */
  respondWith(url: string, status: number) {
    this.responses.set(url, status);
  }

  async send(url: string, body: string, headers: Record<string, string>): Promise<WebhookSendResult> {
    this.received.push({ url, headers, body });
    const status = this.responses.get(url) ?? 200;
    return { statusCode: status, error: null, responseBody: status === 200 ? 'ok' : `status ${status}`, durationMs: 1 };
  }
}

/** Wraps the simulated bank and counts how many times each transfer is actually sent. */
export class CountingPayoutProcessor implements PayoutProcessor {
  private readonly sends = new Map<string, number>();
  constructor(private readonly inner: PayoutProcessor) {}
  sendsOf = (transferId: string) => this.sends.get(transferId) ?? 0;
  send(request: PayoutRequest): Promise<ChargeResult> {
    this.sends.set(request.transferId, this.sendsOf(request.transferId) + 1);
    return this.inner.send(request);
  }
}

/** Wraps the simulated bank and counts how many times each direct debit is actually sent. */
export class CountingDirectDebitProcessor implements DirectDebitProcessor {
  private readonly sends = new Map<string, number>();
  constructor(private readonly inner: DirectDebitProcessor) {}
  sendsOf = (directDebitId: string) => this.sends.get(directDebitId) ?? 0;
  debit(request: DebitRequest): Promise<ChargeResult> {
    this.sends.set(request.directDebitId, this.sendsOf(request.directDebitId) + 1);
    return this.inner.debit(request);
  }
}

export interface Response<T = any> {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: T;
  text: string;
}

/** An HTTP client for the in-process app (supertest against the Nest HTTP server). */
export class Client {
  constructor(
    private readonly app: INestApplication,
    readonly bearer?: string,
  ) {}

  async request<T = any>(method: string, url: string, options: { body?: unknown; headers?: Record<string, string> } = {}): Promise<Response<T>> {
    let req = request(this.app.getHttpServer())[method.toLowerCase() as 'get'](url);
    if (this.bearer) req = req.set('authorization', `Bearer ${this.bearer}`);
    if (options.body !== undefined) req = req.set('content-type', 'application/json');
    for (const [name, value] of Object.entries(options.headers ?? {})) req = req.set(name, value);
    // Raw text, so a test can send malformed JSON; parsed here rather than by supertest.
    const response = await (options.body === undefined ? req : req.send(typeof options.body === 'string' ? options.body : JSON.stringify(options.body))).buffer(true).parse((res, done) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => done(null, text));
    });
    const text = response.body as string;
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      /* not JSON */
    }
    return { status: response.status, headers: response.headers, body: body as T, text };
  }

  get = <T = any>(url: string, headers?: Record<string, string>) => this.request<T>('GET', url, { headers });
  post = <T = any>(url: string, body?: unknown, headers?: Record<string, string>) => this.request<T>('POST', url, { body, headers });
  put = <T = any>(url: string, body?: unknown) => this.request<T>('PUT', url, { body });
  delete = <T = any>(url: string) => this.request<T>('DELETE', url);

  /** GET that must succeed; returns the body. */
  async json<T = any>(url: string): Promise<T> {
    const r = await this.get<T>(url);
    if (r.status >= 300) throw new Error(`GET ${url} → ${r.status}: ${r.text}`);
    return r.body;
  }
}

export const TestCards = {
  Approved: '4242 4242 4242 4242',
  Mastercard: '5555 5555 5555 4444',
  Declined: '4000 0000 0000 0002',
  InsufficientFunds: '4000 0000 0000 9995',
  NoResponse: '4000 0000 0000 0119',
  RefundDeclined: '4000 0000 0000 0077',
  RefundNoResponse: '4000 0000 0000 0085',
};

export const HOUR = 3_600_000;
export const newKey = () => crypto.randomUUID();
export const checkoutToken = (payment: { checkoutUrl: string }) => payment.checkoutUrl.split('/').at(-1)!;

export interface Merchant {
  id: string;
  keys: { testSecretKey: string; testPublicKey: string; liveSecretKey: string; livePublicKey: string };
  test: Client;
  live: Client;
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;

/** Hosts the API in process against the test database, like the .NET suite's InstantlyApiFactory. */
export async function createHarness(env: Record<string, string> = {}) {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: inject('databaseUrl'),
    REDIS_URL: inject('redisUrl'),
    DATABASE_POOL_SIZE: '15',
    LOG_LEVEL: 'silent',
    ADMIN_API_KEY: AdminKey,
    // Tests see production URL rules. (Requests go to WebhookReceiver, not the network.)
    WEBHOOKS_ALLOW_PRIVATE_NETWORKS: 'false',
    // Every injected request comes from one "IP"; keep the suite from throttling itself.
    RATE_LIMIT_GLOBAL: '1000000/60',
    WORKERS_ENABLED: 'false',
    ...env,
  });
  const clock = new TestClock();
  const webhooks = new WebhookReceiver();
  const payouts = new CountingPayoutProcessor(new SimulatedBankNetwork());
  const debits = new CountingDirectDebitProcessor(new SimulatedBankNetwork());
  const container: Container = createContainer(config, { clock, webhookSender: webhooks, payoutProcessor: payouts, directDebitProcessor: debits });
  const app = await createApp(container, pino({ level: 'silent' }));

  const client = (bearer?: string) => new Client(app, bearer);
  const admin = client(AdminKey);

  return {
    app,
    container,
    clock,
    webhooks,
    payouts,
    debits,
    client,
    admin,
    browser: client(),

    /** Onboards a fresh merchant so each test runs in its own tenant. */
    async createMerchant(name = 'Test Merchant'): Promise<Merchant> {
      const r = await admin.post('/api/admin/merchants', { name, email: 'owner@example.com' });
      if (r.status !== 201) throw new Error(`create merchant → ${r.status}: ${r.text}`);
      return { id: r.body.merchant.id, keys: r.body.keys, test: client(r.body.keys.testSecretKey), live: client(r.body.keys.liveSecretKey) };
    },

    async enableLive(merchantId: string) {
      expect((await admin.post(`/api/admin/merchants/${merchantId}/enable-live`)).status).toBe(200);
    },

    runJob: (name: keyof Container['jobs']) => container.jobs[name].runOnce(),

    /** Asserts the ledger's invariants hold across the whole database. */
    async assertLedgerBalanced() {
      const report = await admin.json('/api/admin/ledger/reconciliation');
      expect(report.problems).toEqual([]);
      expect(report.balanced).toBe(true);
    },

    /** Every audit row as JSON text, to check nothing sensitive was stored. */
    async rawAuditTable(): Promise<string> {
      const rows = await container.db.prisma.$queryRaw<{ v: string }[]>`SELECT row_to_json(a)::text AS v FROM audit_logs a`;
      return rows.map((r) => r.v).join('\n');
    },

    async rawPaymentRow(paymentId: string): Promise<string> {
      const rows = await container.db.prisma.$queryRaw<{ v: string }[]>`SELECT row_to_json(p)::text AS v FROM payments p WHERE id = ${paymentId}::uuid`;
      return rows[0]!.v;
    },

    /** Closes the app; its shutdown hooks close the container. */
    async close() {
      await app.close();
    },
  };
}

// ------------------------------------------------------------------------------- helpers

export async function createPayment(
  merchant: Client,
  options: { amount?: number; currency?: string; reference?: string; expiresInMinutes?: number; callbackUrl?: string; metadata?: Record<string, string> } = {},
) {
  const r = await merchant.post(
    '/api/payments',
    {
      amount: options.amount ?? 150_000,
      currency: options.currency ?? 'NGN',
      reference: options.reference ?? `order-${crypto.randomUUID()}`,
      customerEmail: 'customer@example.com',
      expiresInMinutes: options.expiresInMinutes,
      callbackUrl: options.callbackUrl,
      metadata: options.metadata,
    },
    { 'idempotency-key': newKey() },
  );
  if (r.status !== 201) throw new Error(`create payment → ${r.status}: ${r.text}`);
  return r.body;
}

export function pay(browser: Client, payment: { checkoutUrl: string }, cardNumber: string, expiry = '12/40', cvv = '123') {
  const [month, year] = expiry.split('/').map(Number);
  return browser.post(`/api/checkout/${checkoutToken(payment)}/card`, { number: cardNumber, expiryMonth: month, expiryYear: year, cvv });
}

/** Creates a payment and pays it with an approved (or the given) test card. */
export async function createSucceededPayment(merchant: Client, browser: Client, options: { amount?: number; currency?: string; card?: string } = {}) {
  const payment = await createPayment(merchant, options);
  const r = await pay(browser, payment, options.card ?? TestCards.Approved);
  if (r.status !== 200) throw new Error(`pay → ${r.status}: ${r.text}`);
  return merchant.json(`/api/payments/${payment.id}`);
}

export const refund = (merchant: Client, paymentId: string, amount?: number, idempotencyKey?: string) =>
  merchant.post('/api/refunds', { paymentId, amount, reason: 'customer request' }, { 'idempotency-key': idempotencyKey ?? newKey() });
