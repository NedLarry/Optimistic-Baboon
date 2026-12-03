import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Client, type Harness, type Merchant, createHarness, createPayment, newKey } from './support/harness.js';

let h: Harness;
let m: Merchant;
let client: Client;
beforeAll(async () => (h = await createHarness()));
afterAll(() => h.close());
beforeEach(async () => {
  m = await h.createMerchant();
  client = m.test;
});

const validBody = (amount = 150_000, reference?: string) => ({
  amount,
  currency: 'NGN',
  reference: reference ?? `order-${crypto.randomUUID()}`,
  description: 'Test payment',
  customerEmail: 'customer@example.com',
});

const create = (key: string | null, body: unknown, c: Client = client) =>
  c.post('/api/payments', body, key === null ? {} : { 'idempotency-key': key });

const countWithKey = (key: string) => h.container.db.prisma.payment.count({ where: { merchantId: m.id, idempotencyKey: key } });

describe('creating payments', () => {
  it('returns the created payment', async () => {
    const r = await create(newKey(), validBody());

    expect(r.status).toBe(201);
    expect(r.headers['idempotent-replayed']).toBeUndefined();
    expect([r.body.amount, r.body.currency, r.body.status]).toEqual([150_000, 'NGN', 'Pending']);
    expect(r.headers.location).toBe(`/api/payments/${r.body.id}`);
  });

  it('returns the original payment for a retry with the same key and body', async () => {
    const key = newKey();
    const body = validBody();
    const first = await create(key, body);
    const second = await create(key, body);

    expect([first.status, second.status]).toEqual([201, 201]);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body.id).toBe(first.body.id);
    expect(await countWithKey(key)).toBe(1);
  });

  it('refuses the same key with a different body, creating nothing', async () => {
    const key = newKey();
    await create(key, validBody(150_000));
    const r = await create(key, validBody(999_999));

    expect(r.status).toBe(422);
    expect(r.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(r.body.code).toBe('idempotency_key_reused');
    expect(await countWithKey(key)).toBe(1);
  });

  it('creates exactly one payment from concurrent duplicates', async () => {
    const key = newKey();
    const body = validBody();
    const responses = await Promise.all(Array.from({ length: 20 }, () => create(key, body)));

    expect(responses.every((r) => r.status === 201)).toBe(true);
    expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
    expect(responses.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(19);
    expect(await countWithKey(key)).toBe(1);
  });

  it('needs an Idempotency-Key', async () => {
    const r = await create(null, validBody());
    expect(r.status).toBe(400);
    expect(r.text).toContain('Idempotency-Key');
  });

  it.each([
    [0, 'NGN'],
    [-100, 'NGN'],
    [1000, 'ngn'],
    [1000, 'NAIRA'],
  ])('rejects amount %s in %s', async (amount, currency) => {
    const r = await create(newKey(), { amount, currency, reference: 'order-1', customerEmail: 'c@example.com' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('validation_failed');
  });

  it.each([
    '{"amount":100,"currency":"NGN","reference":"r"}', // no customer email
    '{"amount":100,"currency":"NGN","reference":"r","customerEmail":"not-an-email"}',
    '{"amount":100,"currency":"NGN","reference":"r","customerEmail":"c@x.io","callbackUrl":"javascript:alert(1)"}',
    '{"amount":100,"currency":"NGN","reference":"r","customerEmail":"c@x.io","expiresInMinutes":1}',
    '{"amount":100000000000000,"currency":"NGN","reference":"r","customerEmail":"c@x.io"}',
    '{"amount":1.5,"currency":"NGN","reference":"r","customerEmail":"c@x.io"}',
    '{"amount":100,"currency":"NGN","reference":"   ","customerEmail":"c@x.io"}',
    '{"amount":100,"currency":"NGN","reference":"r","customerEmail":"c@x.io","metadata":{"a":1}}',
    '{not json',
  ])('rejects the invalid body %s', async (json) => {
    const r = await client.request('POST', '/api/payments', { body: json, headers: { 'idempotency-key': newKey() } });
    expect(r.status).toBe(400);
  });

  it('rejects too many metadata entries with a code', async () => {
    const metadata = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, 'v']));
    const r = await create(newKey(), { amount: 100, currency: 'NGN', reference: 'r', customerEmail: 'c@x.io', metadata });

    expect(r.status).toBe(400);
    expect(r.body.code).toBe('invalid_request');
  });

  it('records the customer, callback, metadata and expiry', async () => {
    const p = await createPayment(client, { expiresInMinutes: 30, callbackUrl: 'https://shop.example.com/return', metadata: { orderId: '1001', channel: 'web' } });

    expect(p.customerEmail).toBe('customer@example.com');
    expect(p.callbackUrl).toBe('https://shop.example.com/return');
    expect(p.metadata.orderId).toBe('1001');
    expect(new Date(p.expiresAt).getTime() - new Date(p.createdAt).getTime()).toBe(30 * 60_000);
    expect(p.paidAt).toBeNull();
  });

  it('treats metadata in a different order as the same request', async () => {
    const key = newKey();
    const head = '{"amount":100,"currency":"NGN","reference":"meta-order","customerEmail":"c@example.com",';
    const send = (json: string) => client.request('POST', '/api/payments', { body: json, headers: { 'idempotency-key': key } });
    const first = await send(`${head}"metadata":{"a":"1","b":"2"}}`);
    const second = await send(`${head}"metadata":{"b":"2","a":"1"}}`);

    expect([first.status, second.status]).toEqual([201, 201]);
    expect(second.headers['idempotent-replayed']).toBe('true');
  });

  it('refuses a duplicate reference under a new key', async () => {
    await create(newKey(), validBody(5_000, 'order-dup'));
    const r = await create(newKey(), validBody(5_000, 'order-dup'));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('reference_already_used');
  });
});

describe('reading payments', () => {
  it('gets a payment by id', async () => {
    const created = (await create(newKey(), validBody())).body;
    const r = await client.get(`/api/payments/${created.id}`);
    expect(r.status).toBe(200);
    expect(r.body.id).toBe(created.id);
  });

  it('returns a 404 problem for an unknown or malformed id', async () => {
    const unknown = await client.get(`/api/payments/${crypto.randomUUID()}`);
    const malformed = await client.get('/api/payments/not-a-guid');

    expect(unknown.status).toBe(404);
    expect(unknown.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(malformed.status).toBe(404);
  });

  it('verifies a payment by reference', async () => {
    const created = await createPayment(client, { reference: 'verify-me' });
    expect((await client.json('/api/payments/verify/verify-me')).id).toBe(created.id);
    expect((await client.get('/api/payments/verify/no-such-reference')).status).toBe(404);
  });

  it('pages newest first', async () => {
    const created = [];
    for (let i = 0; i < 5; i++) {
      created.push(await createPayment(client));
      h.clock.advance(1); // the test clock is otherwise frozen
    }
    const page1 = await client.json('/api/payments?take=2');
    const page3 = await client.json('/api/payments?take=2&skip=4');

    expect(page1.total).toBe(5);
    expect(page1.hasMore).toBe(true);
    expect(page1.items.map((p: { id: string }) => p.id)).toEqual([created[4].id, created[3].id]);
    expect(page3.items).toHaveLength(1);
    expect(page3.hasMore).toBe(false);
  });

  it('expires only payments past their expiry', async () => {
    const shortLived = await createPayment(client, { expiresInMinutes: 5 });
    const longLived = await createPayment(client, { expiresInMinutes: 120 });
    h.clock.advance(6 * 60_000);
    await h.runJob('expirePayments');

    expect((await client.json(`/api/payments/${shortLived.id}`)).status).toBe('Expired');
    expect((await client.json(`/api/payments/${longLived.id}`)).status).toBe('Pending');
    // Enum filters match case-insensitively, like ASP.NET's binding.
    expect((await client.json('/api/payments?status=expired')).items.map((p: { id: string }) => p.id)).toEqual([shortLived.id]);
    expect((await client.get('/api/payments?status=Nope')).status).toBe(400);
  });
});

describe('merchant authentication and tenancy', () => {
  const newPayment = (c: Client, key: string, reference: string) =>
    c.post('/api/payments', { amount: 5_000, currency: 'NGN', reference, customerEmail: 'c@example.com' }, { 'idempotency-key': key });

  it('issues prefixed keys for both modes', () => {
    expect(m.keys.testSecretKey).toMatch(/^sk_test_[A-Za-z0-9_-]{32}$/);
    expect(m.keys.testPublicKey).toMatch(/^pk_test_/);
    expect(m.keys.liveSecretKey).toMatch(/^sk_live_/);
    expect(m.keys.livePublicKey).toMatch(/^pk_live_/);
  });

  it('refuses admin calls without the admin key', async () => {
    const anonymous = await h.browser.post('/api/admin/merchants', { name: 'x', email: 'x@x.io' });
    const asMerchant = await client.post('/api/admin/merchants', { name: 'x', email: 'x@x.io' });
    expect([anonymous.status, asMerchant.status]).toEqual([401, 401]);
  });

  it.each([null, 'sk_test_not-a-real-key-at-all-0000000', 'garbage'])('answers a missing or unknown key (%s) with a 401 problem', async (key) => {
    const r = await h.client(key ?? undefined).get(`/api/payments/${crypto.randomUUID()}`);
    expect(r.status).toBe(401);
    expect(r.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(r.headers['www-authenticate']).toBe('Bearer');
  });

  it('refuses publishable keys on secret endpoints', async () => {
    const r = await h.client(m.keys.testPublicKey).get(`/api/payments/${crypto.randomUUID()}`);
    expect(r.status).toBe(403);
  });

  it('refuses live keys until live mode is enabled', async () => {
    const before = await newPayment(m.live, newKey(), 'live-1');
    await h.enableLive(m.id);
    const after = await newPayment(m.live, newKey(), 'live-1');

    expect(before.status).toBe(401);
    expect(before.text).toContain('Live mode');
    expect(after.status).toBe(201);
  });

  it('hides payments from other merchants and across modes', async () => {
    const other = await h.createMerchant('Bob');
    await h.enableLive(m.id);
    const created = (await newPayment(client, newKey(), 'order-1')).body;

    expect((await other.test.get(`/api/payments/${created.id}`)).status).toBe(404);
    expect((await m.live.get(`/api/payments/${created.id}`)).status).toBe(404);
  });

  it('scopes idempotency keys and references to their merchant', async () => {
    // With a globally unique key, Bob's request would have been "replayed" and handed Alice's payment.
    const bob = await h.createMerchant('Bob');
    const key = newKey();
    const a = await newPayment(client, key, 'order-1');
    const b = await newPayment(bob.test, key, 'order-1');

    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.headers['idempotent-replayed']).toBeUndefined();
    expect(b.body.id).not.toBe(a.body.id);
  });

  it('revokes the old key immediately when rolled', async () => {
    const rolled = (await client.post('/api/keys/roll')).body;
    const withOld = await client.get(`/api/payments/${crypto.randomUUID()}`);
    const withNew = await h.client(rolled.secretKey).get(`/api/payments/${crypto.randomUUID()}`);

    expect(rolled.secretKey).toMatch(/^sk_test_/);
    expect(rolled.mode).toBe('test');
    expect(withOld.status).toBe(401);
    expect(withNew.status).toBe(404);
  });

  it('answers an admin key roll for an unknown merchant with 404 not_found', async () => {
    const r = await h.admin.post(`/api/admin/merchants/${crypto.randomUUID()}/keys/roll?mode=Test`);
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('not_found');
  });
});
