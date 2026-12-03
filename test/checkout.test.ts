import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Client, type Harness, TestCards, checkoutToken, createHarness, createPayment, pay } from './support/harness.js';

let h: Harness;
let merchant: Client;
beforeAll(async () => (h = await createHarness()));
afterAll(() => h.close());
beforeEach(async () => (merchant = (await h.createMerchant("Ada's Shop")).test));

const getPayment = (id: string) => merchant.json(`/api/payments/${id}`);

describe('hosted checkout', () => {
  it('shows what the customer is paying for', async () => {
    const payment = await createPayment(merchant, { amount: 250_000 });
    const session = await h.browser.json(`/api/checkout/${checkoutToken(payment)}`);

    expect(session.merchantName).toBe("Ada's Shop");
    expect(session.amount).toBe(250_000);
    expect(session.status).toBe('Pending');
    expect(session.testMode).toBe(true);
  });

  it('succeeds with an approved card and records only the last four digits', async () => {
    const payment = await createPayment(merchant, { callbackUrl: 'https://shop.example.com/done?src=web' });
    const response = await pay(h.browser, payment, TestCards.Approved, '12/40', '987');
    const after = await getPayment(payment.id);

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('Succeeded');
    expect(response.body.redirectUrl).toBe(`https://shop.example.com/done?src=web&reference=${payment.reference}`);
    expect(after.status).toBe('Succeeded');
    expect(after.paidAt).toBeTruthy();
    expect([after.channel, after.cardBrand, after.cardLast4]).toEqual(['card', 'visa', '4242']);

    const row = await h.rawPaymentRow(payment.id);
    expect(row).not.toContain('4242424242424242');
    expect(Object.values(JSON.parse(row))).not.toContain('987'); // the CVV
  });

  it.each([
    [TestCards.Declined, 'card_declined'],
    [TestCards.InsufficientFunds, 'insufficient_funds'],
  ])('fails with a reason for %s', async (card, code) => {
    const payment = await createPayment(merchant);
    const result = await pay(h.browser, payment, card);
    const after = await getPayment(payment.id);

    expect(result.body.status).toBe('Failed');
    expect(after.status).toBe('Failed');
    expect(after.failureCode).toBe(code);
  });

  it.each([
    ['4242 4242 4242 4241', '12/40', '123', 'invalid_card_number'], // fails Luhn
    ['4242 4242 4242 4242', '13/40', '123', 'invalid_expiry'],
    ['4242 4242 4242 4242', '01/20', '123', 'expired_card'],
    ['4242 4242 4242 4242', '12/40', '12', 'invalid_cvv'],
  ])('rejects %s %s %s without consuming the payment', async (number, expiry, cvv, code) => {
    const payment = await createPayment(merchant);
    const response = await pay(h.browser, payment, number, expiry, cvv);

    expect(response.status).toBe(400);
    expect(response.body.code).toBe(code);
    expect((await getPayment(payment.id)).status).toBe('Pending');
  });

  it('refuses to be paid twice', async () => {
    const payment = await createPayment(merchant);
    await pay(h.browser, payment, TestCards.Approved);
    const second = await pay(h.browser, payment, TestCards.Mastercard);

    expect(second.status).toBe(409);
    expect(second.body.code).toBe('payment_not_payable');
    expect((await getPayment(payment.id)).cardBrand).toBe('visa');
  });

  it('charges exactly once under concurrent submissions', async () => {
    const payment = await createPayment(merchant);
    const responses = await Promise.all(Array.from({ length: 10 }, () => pay(h.browser, payment, TestCards.Approved)));

    expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
    expect(responses.filter((r) => r.status !== 200).every((r) => r.status === 409)).toBe(true);
  });

  it('leaves an unanswered charge Processing until an operator resolves it', async () => {
    const payment = await createPayment(merchant);
    const result = await pay(h.browser, payment, TestCards.NoResponse);
    const stuck = await h.admin.json('/api/admin/payments/stuck?olderThanMinutes=0');
    const resolved = await h.admin.post(`/api/admin/payments/${payment.id}/resolve`, { succeeded: true, note: 'confirmed with acquirer' });
    const again = await h.admin.post(`/api/admin/payments/${payment.id}/resolve`, { succeeded: false });

    expect(result.body.status).toBe('Processing');
    expect(stuck.map((p: { id: string }) => p.id)).toContain(payment.id);
    expect(resolved.status).toBe(200);
    expect((await getPayment(payment.id)).status).toBe('Succeeded');
    expect(again.status).toBe(409);
    await h.assertLedgerBalanced();
  });

  it('abandons the payment on cancel and blocks paying it', async () => {
    const payment = await createPayment(merchant, { callbackUrl: 'https://shop.example.com/done' });
    const cancelled = await h.browser.post(`/api/checkout/${checkoutToken(payment)}/cancel`);
    const paid = await pay(h.browser, payment, TestCards.Approved);

    expect(cancelled.body.status).toBe('Abandoned');
    expect(cancelled.body.redirectUrl).toMatch(/^https:\/\/shop\.example\.com\/done\?reference=/);
    expect(paid.status).toBe(409);
    expect((await getPayment(payment.id)).status).toBe('Abandoned');
  });

  it('accepts a cancel sent with a JSON content type and no body', async () => {
    const payment = await createPayment(merchant);
    const r = await h.browser.request('POST', `/api/checkout/${checkoutToken(payment)}/cancel`, { headers: { 'content-type': 'application/json' } });
    expect(r.status).toBe(200);
  });

  it('refuses payment after expiry and records the expiry', async () => {
    const payment = await createPayment(merchant, { expiresInMinutes: 5 });
    h.clock.advance(5 * 60_000);
    const session = await h.browser.json(`/api/checkout/${checkoutToken(payment)}`);
    const response = await pay(h.browser, payment, TestCards.Approved);

    expect(session.status).toBe('Expired');
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('payment_expired');
    expect((await getPayment(payment.id)).status).toBe('Expired');
  });

  it('returns 404 for an unknown or malformed token', async () => {
    expect((await h.browser.get(`/api/checkout/${'x'.repeat(43)}`)).status).toBe(404);
    expect((await h.browser.get('/api/checkout/short')).status).toBe(404);
    expect((await h.browser.get(`/checkout/${'<'.repeat(43)}`)).status).toBe(404);
  });

  it('serves the checkout page with strict security headers', async () => {
    const payment = await createPayment(merchant);
    const response = await h.browser.get(new URL(payment.checkoutUrl).pathname);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^text\/html/);
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(response.headers['x-frame-options']).toBe('DENY');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.text).toContain(`/api/checkout/${checkoutToken(payment)}`);
  });

  it('gives the merchant the checkout URL on the payment', async () => {
    const payment = await createPayment(merchant);
    expect(payment.checkoutUrl).toMatch(/^http:\/\/localhost:5139\/checkout\/[A-Za-z0-9_-]{43}$/);
  });
});
