import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Client, type Harness, type Merchant, TestCards, checkoutToken, createHarness, createPayment, newKey, pay, refund } from './support/harness.js';

let h: Harness;
let m: Merchant;
let client: Client;
beforeAll(async () => (h = await createHarness()));
afterAll(() => h.close());
beforeEach(async () => {
  m = await h.createMerchant();
  client = m.test;
});

describe('health', () => {
  it('reports liveness and readiness', async () => {
    expect((await h.browser.get('/api/health')).body.status).toBe('Healthy');
    const ready = await h.browser.get('/api/health/ready');
    expect([ready.status, ready.body.status]).toEqual([200, 'Ready']);
  });

  it('answers an unknown route with a problem', async () => {
    const r = await h.browser.get('/api/does-not-exist');
    expect(r.status).toBe(404);
    expect(r.headers['content-type']).toMatch(/^application\/problem\+json/);
  });
});

describe('correlation ids', () => {
  it('echoes a well-formed id and replaces anything else', async () => {
    const id = async (value?: string) => (await h.browser.get('/api/health', value === undefined ? {} : { 'x-correlation-id': value })).headers['x-correlation-id'];

    expect(await id('order-1001.retry-2')).toBe('order-1001.retry-2');
    expect(await id()).toMatch(/^[0-9a-f]{32}$/);
    expect(await id('bad id <script>')).toMatch(/^[0-9a-f]{32}$/);
    expect(await id('a'.repeat(65))).toMatch(/^[0-9a-f]{32}$/);
  });

  it('puts the correlation id in error bodies', async () => {
    const r = await client.get(`/api/refunds/${crypto.randomUUID()}`, { 'x-correlation-id': 'trace-me' });
    expect(r.body.correlationId).toBe('trace-me');
  });
});

describe('audit log', () => {
  // Found by correlation id: every test file shares one database and moves its own clock, so
  // "newest first" across files says nothing about this file's requests.
  const auditEntry = (correlationId: string) => h.container.db.prisma.auditLog.findFirstOrThrow({ where: { correlationId } });

  it('records merchant changes', async () => {
    const payment = await createPayment(client, { amount: 4_200 });
    await client.post('/api/keys/roll');
    const rolled = (await h.admin.post(`/api/admin/merchants/${m.id}/keys/roll?mode=Test`)).body.secretKey;
    const logs = (await h.client(rolled).json('/api/audit-logs')).items;

    const created = logs.filter((l: { route: string }) => l.route === 'api/payments');
    expect(created).toHaveLength(1);
    expect([created[0].method, created[0].statusCode, created[0].actorType]).toEqual(['POST', 201, 'api_key']);
    expect(created[0].idempotencyKey).toBeTruthy();
    expect(created[0].requestBody).toContain('4200');
    expect(created[0].requestBody).toContain(payment.reference);
    expect(logs.map((l: { route: string }) => l.route)).toContain('api/keys/roll');
  });

  it('never stores card details or the checkout token', async () => {
    const payment = await createPayment(client);
    const correlationId = `card-${crypto.randomUUID()}`;
    await h.browser.post(
      `/api/checkout/${checkoutToken(payment)}/card`,
      { number: '4242 4242 4242 4242', expiryMonth: 12, expiryYear: 40, cvv: '987' },
      { 'x-correlation-id': correlationId },
    );

    const raw = await h.rawAuditTable();
    const checkout = await auditEntry(correlationId);

    expect(checkout.route).toBe('api/checkout/:token/card');
    expect(checkout.actorType).toBe('anonymous');
    expect(checkout.requestBody).toBe('{"token":"[REDACTED]","card":"[REDACTED]"}');
    expect(raw).not.toContain('4242424242424242');
    expect(raw).not.toContain('4242 4242 4242 4242');
    expect(raw).not.toContain(checkoutToken(payment));
  });

  it('records rejected requests too', async () => {
    const correlationId = `intruder-${crypto.randomUUID()}`;
    await h.browser.post('/api/admin/merchants', { name: 'intruder', email: 'x@example.com' }, { 'x-correlation-id': correlationId });

    expect(await auditEntry(correlationId)).toEqual(
      expect.objectContaining({ route: 'api/admin/merchants', statusCode: 401, actorType: 'anonymous', requestBody: null }),
    );
  });

  it('keeps the route of a failed request', async () => {
    const pending = await createPayment(client);
    const refused = await refund(client, pending.id);
    const logs = (await client.json('/api/audit-logs')).items;

    expect(refused.status).toBe(409);
    expect(logs).toContainEqual(expect.objectContaining({ route: 'api/refunds', statusCode: 409 }));
    expect(logs.map((l: { route: string }) => l.route)).not.toContain('(unmatched)');
  });
});

describe('rate limits', () => {
  let limited: Harness;
  beforeAll(async () => (limited = await createHarness({ RATE_LIMIT_FINANCIAL: '3/60', RATE_LIMIT_CHECKOUT: '2/60' })));
  afterAll(() => limited.close());

  it('limits financial calls per API key', async () => {
    const alice = (await limited.createMerchant()).test;
    const bob = (await limited.createMerchant()).test;

    for (let i = 0; i < 3; i++) await createPayment(alice);
    const over = await alice.post('/api/payments', { amount: 100, currency: 'NGN', reference: 'over', customerEmail: 'c@x.io' }, { 'idempotency-key': newKey() });
    const bobStillWorks = await createPayment(bob);
    const aliceCanStillRead = await alice.get('/api/payments');

    expect(over.status).toBe(429);
    expect(over.body.code).toBe('rate_limited');
    expect(over.headers['retry-after']).toBeTruthy();
    expect(bobStillWorks.id).toBeTruthy();
    expect(aliceCanStillRead.status).toBe(200);
  });

  it('limits checkout attempts per session', async () => {
    const merchant = (await limited.createMerchant()).test;
    const payment = await createPayment(merchant);
    const other = await createPayment(merchant);

    await pay(limited.browser, payment, '4242 4242 4242 4241'); // invalid number: 400, still counted
    await pay(limited.browser, payment, '4242 4242 4242 4241');
    const third = await pay(limited.browser, payment, TestCards.Approved);
    const otherSession = await pay(limited.browser, other, TestCards.Approved);

    expect(third.status).toBe(429);
    expect(otherSession.status).toBe(200);
  });
});
