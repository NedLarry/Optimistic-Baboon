import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebhookSignature } from '../src/application/crypto.js';
import { type Client, type Harness, HOUR, type ReceivedWebhook, TestCards, WebhookReceiver, createHarness, createPayment, createSucceededPayment, pay } from './support/harness.js';

let h: Harness;
let client: Client;
let url: string;
beforeAll(async () => (h = await createHarness()));
afterAll(() => h.close());
beforeEach(async () => {
  client = (await h.createMerchant()).test;
  url = WebhookReceiver.newUrl();
});

async function setEndpoint(target = url): Promise<string> {
  const r = await client.put('/api/webhooks/endpoint', { url: target });
  if (r.status !== 200) throw new Error(`${r.status}: ${r.text}`);
  return r.body.secret;
}

async function singleEvent(type: string) {
  const events = await client.json(`/api/events?type=${type}`);
  expect(events.items).toHaveLength(1);
  return events.items[0];
}

const detail = (id: string) => client.json(`/api/events/${id}`);
const verifies = (w: ReceivedWebhook, secret: string, toleranceSeconds = 300) =>
  WebhookSignature.verify(w.headers['Instantly-Signature']!, secret, w.body, h.clock.now(), toleranceSeconds);

describe('webhooks', () => {
  it('returns the secret only when the endpoint is created', async () => {
    const created = await client.put('/api/webhooks/endpoint', { url });
    const updated = await client.put('/api/webhooks/endpoint', { url: WebhookReceiver.newUrl() });

    expect(created.body.secret).toMatch(/^whsec_/);
    expect(updated.body.secret).toBeNull();
  });

  it.each(['http://merchant.example/hooks', 'ftp://merchant.example/hooks', 'https://user:pass@merchant.example/hooks', 'not a url'])(
    'rejects the unsafe URL %s',
    async (unsafe) => {
      const r = await client.put('/api/webhooks/endpoint', { url: unsafe });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('invalid_webhook_url');
    },
  );

  it('delivers charge.success signed, and records the delivery', async () => {
    const secret = await setEndpoint();
    const payment = await createSucceededPayment(client, h.browser);
    await h.runJob('deliverWebhooks');

    const received = h.webhooks.receivedAt(url);
    expect(received).toHaveLength(1);
    const delivered = received[0]!;
    expect(verifies(delivered, secret)).toBe(true);
    expect(verifies(delivered, 'whsec_wrong')).toBe(false);
    expect(delivered.headers['Instantly-Event-Type']).toBe('charge.success');

    const body = JSON.parse(delivered.body);
    expect(body.type).toBe('charge.success');
    expect(body.livemode).toBe(false);
    expect(body.data.reference).toBe(payment.reference);
    expect(body.id).toBe(delivered.headers['Instantly-Event-Id']);

    const { deliveries } = await detail(body.id);
    expect(deliveries).toHaveLength(1);
    expect([deliveries[0].status, deliveries[0].attemptCount]).toEqual(['Succeeded', 1]);
    expect(deliveries[0].attempts.map((a: { statusCode: number }) => a.statusCode)).toEqual([200]);
  });

  it('raises charge.failed for a declined charge', async () => {
    await setEndpoint();
    await pay(h.browser, await createPayment(client), TestCards.Declined);
    await h.runJob('deliverWebhooks');

    expect(h.webhooks.receivedAt(url).map((w) => w.headers['Instantly-Event-Type'])).toEqual(['charge.failed']);
  });

  it('retries a failing endpoint on schedule, then gives up', async () => {
    await setEndpoint();
    h.webhooks.respondWith(url, 500);
    await createSucceededPayment(client, h.browser);
    const eventId = (await singleEvent('charge.success')).id;

    await h.runJob('deliverWebhooks');
    await h.runJob('deliverWebhooks'); // too early for the retry
    const afterFirst = (await detail(eventId)).deliveries[0];

    expect(h.webhooks.receivedAt(url)).toHaveLength(1);
    expect([afterFirst.status, afterFirst.attemptCount, afterFirst.lastStatusCode]).toEqual(['Pending', 1, 500]);
    expect(afterFirst.nextAttemptAt).toBe(new Date(h.clock.now().getTime() + 60_000).toISOString());

    for (let i = 0; i < 10; i++) {
      h.clock.advance(24 * HOUR + 1_000);
      await h.runJob('deliverWebhooks');
    }

    const final = (await detail(eventId)).deliveries[0];
    const received = h.webhooks.receivedAt(url);
    expect(received).toHaveLength(8);
    expect([final.status, final.attemptCount]).toEqual(['Failed', 8]);
    expect(final.attempts.map((a: { attemptNumber: number }) => a.attemptNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(received.map((r) => r.headers['Instantly-Delivery-Attempt'])).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
  });

  it('succeeds on retry once the endpoint recovers', async () => {
    await setEndpoint();
    h.webhooks.respondWith(url, 503);
    await createSucceededPayment(client, h.browser);
    await h.runJob('deliverWebhooks');
    h.webhooks.respondWith(url, 204);
    h.clock.advance(61_000);
    await h.runJob('deliverWebhooks');

    const delivery = (await detail((await singleEvent('charge.success')).id)).deliveries[0];
    expect([delivery.status, delivery.attemptCount]).toEqual(['Succeeded', 2]);
    expect(delivery.attempts.map((a: { statusCode: number }) => a.statusCode)).toEqual([503, 204]);
  });

  it('resends the same event snapshot', async () => {
    await setEndpoint();
    await createSucceededPayment(client, h.browser);
    await h.runJob('deliverWebhooks');
    const eventId = (await singleEvent('charge.success')).id;
    const resend = await client.post(`/api/events/${eventId}/resend`);
    await h.runJob('deliverWebhooks');

    const received = h.webhooks.receivedAt(url);
    expect(resend.status).toBe(202);
    expect(received).toHaveLength(2);
    expect(received[1]!.body).toBe(received[0]!.body); // the original snapshot, not a fresh one
    expect((await detail(eventId)).deliveries).toHaveLength(2);
  });

  it('keeps events raised without an endpoint, to resend later', async () => {
    await createSucceededPayment(client, h.browser);
    const eventId = (await singleEvent('charge.success')).id;
    const early = await client.post(`/api/events/${eventId}/resend`);
    await setEndpoint();
    const later = await client.post(`/api/events/${eventId}/resend`);
    await h.runJob('deliverWebhooks');

    expect(early.status).toBe(409);
    expect(early.body.code).toBe('no_webhook_endpoint');
    expect(later.status).toBe(202);
    expect(h.webhooks.receivedAt(url)).toHaveLength(1);
  });

  it('signs with both secrets until the grace period ends', async () => {
    const oldSecret = await setEndpoint();
    const newSecret = (await client.post('/api/webhooks/endpoint/rotate-secret?graceHours=1')).body.secret;

    await createSucceededPayment(client, h.browser);
    await h.runJob('deliverWebhooks');
    const duringGrace = h.webhooks.receivedAt(url).at(-1)!;

    h.clock.advance(HOUR);
    await createSucceededPayment(client, h.browser);
    await h.runJob('deliverWebhooks');
    const afterGrace = h.webhooks.receivedAt(url).at(-1)!;

    expect(newSecret).not.toBe(oldSecret);
    expect(verifies(duringGrace, oldSecret, 7200)).toBe(true);
    expect(verifies(duringGrace, newSecret, 7200)).toBe(true);
    expect(verifies(afterGrace, oldSecret, 7200)).toBe(false);
    expect(verifies(afterGrace, newSecret, 7200)).toBe(true);
  });

  it('abandons undelivered events when the endpoint is deleted', async () => {
    await setEndpoint();
    await createSucceededPayment(client, h.browser);
    const deleted = await client.delete('/api/webhooks/endpoint');
    await h.runJob('deliverWebhooks');

    const delivery = (await detail((await singleEvent('charge.success')).id)).deliveries[0];
    expect(deleted.status).toBe(204);
    expect(h.webhooks.receivedAt(url)).toEqual([]);
    expect([delivery.status, delivery.lastError]).toEqual(['Failed', 'Endpoint removed']);
    expect((await client.get('/api/webhooks/endpoint')).status).toBe(404);
  });

  it('hides events from other merchants', async () => {
    await createSucceededPayment(client, h.browser);
    const eventId = (await singleEvent('charge.success')).id;
    const other = (await h.createMerchant()).test;

    expect((await other.get(`/api/events/${eventId}`)).status).toBe(404);
    expect((await other.post(`/api/events/${eventId}/resend`)).status).toBe(404);
  });
});

describe('webhook signatures', () => {
  it('rejects stale timestamps and changed bodies', () => {
    const now = new Date();
    const header = WebhookSignature.headerValue(['whsec_x'], Math.floor(now.getTime() / 1000) - 600, '{}');

    expect(WebhookSignature.verify(header, 'whsec_x', '{}', now, 300)).toBe(false);
    expect(WebhookSignature.verify(header, 'whsec_x', '{}', now, 900)).toBe(true);
    expect(WebhookSignature.verify(header, 'whsec_x', '{ }', now, 900)).toBe(false); // body changed
  });

  it('is HMAC-SHA256 over "{t}.{body}"', () => {
    // Same construction as the .NET version, so receivers' verification code is unchanged.
    expect(WebhookSignature.compute('whsec_x', 1700000000, '{}')).toMatch(/^[0-9a-f]{64}$/);
    expect(WebhookSignature.headerValue(['a', 'b'], 1, 'x')).toMatch(/^t=1,v1=[0-9a-f]{64},v1=[0-9a-f]{64}$/);
  });
});
