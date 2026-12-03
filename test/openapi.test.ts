import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Body, errorStatuses, operations, responseSchema } from '../src/api/openapi/document.js';
import { Problem } from '../src/api/openapi/schemas.js';
import { loadConfig } from '../src/config.js';
import {
  type Client,
  type Harness,
  HOUR,
  type Response,
  TestCards,
  WebhookReceiver,
  checkoutToken,
  createHarness,
  createSucceededPayment,
  newKey,
} from './support/harness.js';

let h: Harness;
beforeAll(async () => (h = await createHarness()));
afterAll(() => h.close());

/** Every documented operation, matched by method and path template (literal segments first). */
const templates = operations
  .map((op) => ({ op, pattern: new RegExp(`^${op.path.replace(/\{\w+\}/g, '[^/]+')}$`), params: (op.path.match(/\{/g) ?? []).length }))
  .sort((a, b) => a.params - b.params);
const findOperation = (method: string, path: string) => templates.find((t) => t.op.method === method && t.pattern.test(path))?.op;

/** (operationId status) pairs whose documented response a real response was checked against. */
const exercised = new Set<string>();

/** Fails if `r` is not what the document says `method url` answers with. */
function check(method: string, url: string, r: Response) {
  const path = url.split('?')[0]!;
  const op = findOperation(method, path);
  expect(op, `${method.toUpperCase()} ${path} is not in the OpenAPI document`).toBeDefined();

  const documented = op!.responses[r.status] as { body: Body } | undefined;
  if (documented) {
    exercised.add(`${op!.operationId} ${r.status}`);
    const schema = responseSchema(documented.body);
    if (!schema) return;
    const parsed = schema.safeParse(r.body);
    expect(parsed.success, `${method.toUpperCase()} ${path} → ${r.status} does not match its documented schema: ${parsed.error?.message}`).toBe(true);
  } else {
    expect(errorStatuses(op!), `${method.toUpperCase()} ${path} → ${r.status} is not documented: ${r.text}`).toContain(r.status);
    const parsed = Problem.safeParse(r.body);
    expect(parsed.success, `${method.toUpperCase()} ${path} → ${r.status} is not a problem document: ${r.text}`).toBe(true);
  }
}

/** A client whose every response is checked against the document. */
const checked = (client: Client) => ({
  get: async (url: string, headers?: Record<string, string>) => {
    const r = await client.get(url, headers);
    check('get', url, r);
    return r;
  },
  post: async (url: string, body?: unknown, headers?: Record<string, string>) => {
    const r = await client.post(url, body, headers);
    check('post', url, r);
    return r;
  },
  put: async (url: string, body?: unknown) => {
    const r = await client.put(url, body);
    check('put', url, r);
    return r;
  },
  delete: async (url: string) => {
    const r = await client.delete(url);
    check('delete', url, r);
    return r;
  },
});

const idem = () => ({ 'idempotency-key': newKey() });

describe('OpenAPI document', () => {
  it('is served, and every $ref and operation id in it is sound', async () => {
    const r = await h.browser.get('/openapi.json');
    const doc = r.body;

    expect(r.status).toBe(200);
    expect(doc.openapi).toBe('3.1.0');
    const ids = operations.map((o) => o.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const [, name] of r.text.matchAll(/"\$ref":"#\/components\/schemas\/(\w+)"/g)) expect(doc.components.schemas, `$ref to ${name}`).toHaveProperty(name!);
  });

  it('lists exactly the routes the application serves', () => {
    // Express 5 keeps Nest's routes on the app's router. Not API: the docs' own routes, and the
    // catch-all Nest adds to answer unknown paths with 404.
    const stack = (h.app.getHttpAdapter().getInstance() as { router: { stack: { route?: { path: string; methods: Record<string, boolean> } }[] } }).router.stack;
    const served = stack
      .filter((l) => l.route && !l.route.path.includes('*'))
      .flatMap((l) => Object.keys(l.route!.methods).map((m) => `${m} ${l.route!.path.replace(/:(\w+)/g, '{$1}')}`))
      .filter((r) => !/ \/(docs|openapi\.json|$)/.test(r));
    const documented = operations.map((o) => `${o.method} ${o.path}`);

    expect(served.sort()).toEqual([...documented].sort());
  });

  it('describes every response the API gives', async () => {
    const admin = checked(h.admin);
    const browser = checked(h.browser);
    const webhookUrl = WebhookReceiver.newUrl();

    // --- onboarding and health
    const createdMerchant = (await admin.post('/api/admin/merchants', { name: 'Docs Merchant', email: 'docs@example.com' })).body;
    const merchantId = createdMerchant.merchant.id;
    let m = checked(h.client(createdMerchant.keys.testSecretKey));
    await admin.get(`/api/admin/merchants/${merchantId}`);
    await admin.post(`/api/admin/merchants/${merchantId}/enable-live`);
    await admin.post(`/api/admin/merchants/${merchantId}/keys/roll?mode=Live`);
    await browser.get('/api/health');
    await browser.get('/api/health/ready');
    await checked(h.client()).get('/api/payments'); // 401
    await checked(h.client(createdMerchant.keys.testPublicKey)).get('/api/payments'); // 403

    // --- webhooks first, so the events below have somewhere to go
    await m.get('/api/webhooks/endpoint'); // 404: none yet
    await m.put('/api/webhooks/endpoint', { url: webhookUrl });

    // --- payments and checkout
    const paymentBody = { amount: 150_000, currency: 'NGN', reference: `docs-${newKey()}`, customerEmail: 'c@example.com' };
    const key = newKey();
    const payment = (await m.post('/api/payments', paymentBody, { 'idempotency-key': key })).body;
    await m.post('/api/payments', { ...paymentBody, amount: 1 }, { 'idempotency-key': key }); // 422
    await m.post('/api/payments', paymentBody, idem()); // 409
    await m.post('/api/payments', { amount: 'lots' }, idem()); // 400
    await m.get(`/api/payments/${payment.id}`);
    await m.get(`/api/payments/${newKey()}`); // 404
    await m.get(`/api/payments/verify/${payment.reference}`);
    await m.get('/api/payments?status=pending');
    const token = checkoutToken(payment);
    await browser.get(`/checkout/${token}`);
    await browser.get(`/api/checkout/${token}`);
    await browser.post(`/api/checkout/${token}/card`, { number: TestCards.Approved, expiryMonth: 12, expiryYear: 2040, cvv: '123' });
    await browser.post(`/api/checkout/${token}/cancel`); // 409: already paid
    const toCancel = (await m.post('/api/payments', { ...paymentBody, reference: `docs-${newKey()}` }, idem())).body;
    await browser.post(`/api/checkout/${checkoutToken(toCancel)}/cancel`);

    // An unanswered charge, resolved by the operator.
    const unanswered = (await m.post('/api/payments', { ...paymentBody, reference: `docs-${newKey()}` }, idem())).body;
    await browser.post(`/api/checkout/${checkoutToken(unanswered)}/card`, { number: TestCards.NoResponse, expiryMonth: 12, expiryYear: 2040, cvv: '123' });
    await admin.get('/api/admin/payments/stuck?olderThanMinutes=0');
    await admin.post(`/api/admin/payments/${unanswered.id}/resolve`, { succeeded: true, note: 'docs' });
    await admin.post(`/api/admin/payments/${unanswered.id}/resolve`, { succeeded: true }); // 409

    // --- refunds, including one the processor never answers
    const refund = (await m.post('/api/refunds', { paymentId: payment.id, amount: 10_000 }, idem())).body;
    await m.get(`/api/refunds/${refund.id}`);
    await m.get(`/api/refunds?paymentId=${payment.id}`);
    const client = h.client(createdMerchant.keys.testSecretKey);
    const refundable = await createSucceededPayment(client, h.browser, { amount: 150_000, card: TestCards.RefundNoResponse });
    const pendingRefund = (await m.post('/api/refunds', { paymentId: refundable.id, amount: 10_000 }, idem())).body;
    await admin.get('/api/admin/refunds/stuck?olderThanMinutes=0');
    await admin.post(`/api/admin/refunds/${pendingRefund.id}/resolve`, { succeeded: true, note: 'docs' });

    // --- virtual accounts
    const vaBody = { accountReference: `user-${newKey()}`, customerName: 'Ada Obi' };
    const va = (await m.post('/api/virtual-accounts', vaBody)).body;
    await m.post('/api/virtual-accounts', vaBody); // 200: existing
    await m.post('/api/virtual-accounts', { ...vaBody, customerName: 'Someone Else' }); // 409
    await m.get(`/api/virtual-accounts/${va.id}`);
    await m.get(`/api/virtual-accounts/by-reference/${vaBody.accountReference}`);
    await m.get('/api/virtual-accounts?status=active');
    await m.post(`/api/virtual-accounts/${va.id}/deactivate`);
    await m.post(`/api/virtual-accounts/${va.id}/reactivate`);
    const credit = (await m.post(`/api/virtual-accounts/${va.id}/simulate-credit`, { amount: 500_000, sessionId: `S${newKey()}`.slice(0, 40) })).body;
    await m.post(`/api/virtual-accounts/${va.id}/simulate-credit`, { amount: 500_000, sessionId: credit.sessionId }); // 200: repeat
    await m.get(`/api/virtual-accounts/${va.id}/credits`);
    await m.get(`/api/virtual-account-credits?virtualAccountId=${va.id}`);
    await m.get(`/api/virtual-account-credits/${credit.id}`);
    const inbound = { mode: 'Test', accountNumber: va.accountNumber, amount: 20_000, sessionId: `B${newKey()}`.slice(0, 40) };
    await admin.post('/api/admin/inbound-transfers', inbound);
    await admin.post('/api/admin/inbound-transfers', inbound); // 200: repeat

    // --- direct debit
    const mandateBody = { bankCode: '058', accountNumber: '0123456789', customerEmail: 'ada@example.com', maxAmount: 1_000_000, reference: `sub-${newKey()}` };
    const mandate = (await m.post('/api/mandates', mandateBody, idem())).body;
    await m.get(`/api/mandates/${mandate.id}`);
    await m.get(`/api/mandates/by-reference/${mandateBody.reference}`);
    await m.get('/api/mandates?status=pending');
    await m.post('/api/direct-debits', { mandateId: mandate.id, amount: 1_000, reference: `inv-${newKey()}` }, idem()); // 409: not active
    await m.post(`/api/mandates/${mandate.id}/simulate-authorization`, { approved: true });
    const directDebit = (await m.post('/api/direct-debits', { mandateId: mandate.id, amount: 50_000, reference: `inv-${newKey()}` }, idem())).body;
    await h.runJob('dispatchDirectDebits');
    await m.get(`/api/direct-debits/${directDebit.id}`);
    await m.get(`/api/direct-debits/verify/${directDebit.reference}`);
    await m.get(`/api/direct-debits?mandateId=${mandate.id}`);
    const silent = (await m.post('/api/mandates', { ...mandateBody, accountNumber: '0000000006', reference: `sub-${newKey()}` }, idem())).body;
    await admin.post('/api/admin/mandate-notifications', { mode: 'Test', mandateCode: silent.code, event: 'Authorized' });
    const silentDebit = (await m.post('/api/direct-debits', { mandateId: silent.id, amount: 50_000, reference: `inv-${newKey()}` }, idem())).body;
    await h.runJob('dispatchDirectDebits');
    await admin.get('/api/admin/direct-debits/stuck?olderThanMinutes=0');
    await admin.post(`/api/admin/direct-debits/${silentDebit.id}/resolve`, { succeeded: false, failureCode: 'insufficient_funds' });
    await m.post(`/api/mandates/${mandate.id}/cancel`, { reason: 'docs' });

    // --- balance, settlement and payouts
    h.clock.advance(25 * HOUR);
    await h.runJob('settleBalances');
    await m.get('/api/balance');
    await m.get('/api/balance/history?currency=NGN');
    await m.get('/api/settlements');
    await m.get('/api/banks?type=commercial');
    await m.get('/api/banks/resolve?bankCode=058&accountNumber=0123456789');
    await m.get('/api/banks/resolve?bankCode=058&accountNumber=0000000000'); // 400
    const recipient = (await m.post('/api/transfer-recipients', { bankCode: '058', accountNumber: '0123456789' })).body;
    await m.get('/api/transfer-recipients');
    const transfer = (await m.post('/api/transfers', { recipientId: recipient.id, amount: 10_000, reference: `po-${newKey()}` }, idem())).body;
    await m.post('/api/transfers', { recipientId: recipient.id, amount: 10_000_000_000, reference: `po-${newKey()}` }, idem()); // 409
    await m.get(`/api/transfers/${transfer.id}`);
    await m.get(`/api/transfers/verify/${transfer.reference}`);
    await m.get('/api/transfers?status=pending');
    const stuckTransfer = (await m.post('/api/transfers', { bankCode: '058', accountNumber: '0000000005', amount: 10_000, reference: `po-${newKey()}` }, idem())).body;
    await h.runJob('dispatchTransfers');
    await admin.get('/api/admin/transfers/stuck?olderThanMinutes=0');
    await admin.post(`/api/admin/transfers/${stuckTransfer.id}/resolve`, { succeeded: true, note: 'docs' });
    await m.delete(`/api/transfer-recipients/${recipient.id}`);

    // --- events and the endpoint
    await h.runJob('deliverWebhooks');
    const events = (await m.get('/api/events')).body;
    await m.get(`/api/events/${events.items[0].id}`);
    await m.post(`/api/events/${events.items[0].id}/resend`);
    await m.get('/api/webhooks/endpoint');
    await m.post('/api/webhooks/endpoint/rotate-secret?graceHours=1');
    await m.delete('/api/webhooks/endpoint');
    await m.post(`/api/events/${events.items[0].id}/resend`); // 409: no endpoint

    // --- account and admin views
    await m.get('/api/audit-logs');
    await admin.get(`/api/admin/audit-logs?merchantId=${merchantId}`);
    await admin.get('/api/admin/ledger/reconciliation');
    const rolled = (await m.post('/api/keys/roll')).body;
    m = checked(h.client(rolled.secretKey));
    await m.get('/api/balance');

    // Every documented success response was seen and matched (a database outage can't be staged here).
    const unexercised = operations.flatMap((op) =>
      Object.keys(op.responses)
        .map((status) => `${op.operationId} ${status}`)
        .filter((k) => !exercised.has(k) && k !== 'ready 503'),
    );
    expect(unexercised).toEqual([]);
  });
});

describe('Swagger UI', () => {
  it('is served with a strict content security policy, from local files only', async () => {
    const page = await h.browser.get('/docs');
    const bundle = await h.browser.get('/docs/swagger-ui-bundle.js');
    const init = await h.browser.get('/docs/init.js');
    const root = await h.browser.get('/');

    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(page.headers['content-security-policy']).toContain("script-src 'self';");
    expect(page.text).not.toMatch(/<script>|https?:\/\//); // no inline script, nothing from elsewhere
    expect([bundle.status, bundle.headers['content-type']]).toEqual([200, 'text/javascript; charset=utf-8']);
    expect(init.text).toContain("url: '/openapi.json'");
    expect(init.text).toContain('persistAuthorization: false');
    expect([root.status, root.headers.location]).toEqual([302, '/docs']);
  });

  it('serves only its own files', async () => {
    for (const path of ['/docs/package.json', '/docs/..%2Fpackage.json', '/docs/index.html', '/docs/%2e%2e%2f%2e%2e%2fpackage.json'])
      expect((await h.browser.get(path)).status, path).toBe(404);
  });

  it('can be turned off, and is off in production unless asked for', async () => {
    const off = await createHarness({ API_DOCS_ENABLED: 'false' });
    try {
      expect((await off.browser.get('/docs')).status).toBe(404);
      expect((await off.browser.get('/openapi.json')).status).toBe(404);
      expect((await off.browser.get('/')).status).toBe(404);
    } finally {
      await off.close();
    }

    const base = { DATABASE_URL: 'postgresql://x', REDIS_URL: 'redis://x' };
    expect(loadConfig({ ...base, NODE_ENV: 'production' }).apiDocsEnabled).toBe(false);
    expect(loadConfig({ ...base, NODE_ENV: 'production', API_DOCS_ENABLED: 'true' }).apiDocsEnabled).toBe(true);
    expect(loadConfig({ ...base, NODE_ENV: 'development' }).apiDocsEnabled).toBe(true);
  });
});
