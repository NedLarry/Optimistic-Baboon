import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Client, type Harness, HOUR, TestCards, createHarness, createPayment, createSucceededPayment, newKey, refund } from './support/harness.js';

let h: Harness;
let merchant: Client;
beforeAll(async () => (h = await createHarness()));
afterAll(() => h.close());
beforeEach(async () => (merchant = (await h.createMerchant()).test));

const balance = async () => (await merchant.json('/api/balance')).find((b: { currency: string }) => b.currency === 'NGN');
const payment = (id: string) => merchant.json(`/api/payments/${id}`);

describe('refunds', () => {
  it('processes a partial refund and takes it from pending', async () => {
    const p = await createSucceededPayment(merchant, h.browser, { amount: 100_000 }); // net 98,500
    const r = await refund(merchant, p.id, 40_000);

    expect(r.status).toBe(201);
    expect([r.body.status, r.body.amount]).toEqual(['Processed', 40_000]);
    expect(r.headers.location).toBe(`/api/refunds/${r.body.id}`);
    expect((await payment(p.id)).amountRefunded).toBe(40_000);
    expect(await balance()).toEqual({ currency: 'NGN', pending: 58_500, available: 0 });
    await h.assertLedgerBalanced();
  });

  it('needs the merchant to cover the fee for a full refund', async () => {
    // Fees are not returned, so refunding all 100,000 needs more than the 98,500 it left.
    const p = await createSucceededPayment(merchant, h.browser, { amount: 100_000 });
    const alone = await refund(merchant, p.id);
    await createSucceededPayment(merchant, h.browser, { amount: 100_000 });
    const covered = await refund(merchant, p.id);

    expect(alone.status).toBe(409);
    expect(alone.body.code).toBe('insufficient_balance');
    expect(covered.status).toBe(201);
    expect(covered.body.amount).toBe(100_000);
    expect((await balance()).pending).toBe(98_500 * 2 - 100_000);
  });

  it('never refunds more than the payment', async () => {
    const p = await createSucceededPayment(merchant, h.browser, { amount: 100_000 });
    await createSucceededPayment(merchant, h.browser, { amount: 100_000 }); // enough balance to cover
    await refund(merchant, p.id, 60_000);
    const tooMuch = await refund(merchant, p.id, 40_001);
    const rest = await refund(merchant, p.id);
    const more = await refund(merchant, p.id, 1);
    const again = await refund(merchant, p.id);

    expect(tooMuch.body.code).toBe('refund_exceeds_payment');
    expect(rest.body.amount).toBe(40_000);
    expect(more.body.code).toBe('payment_fully_refunded');
    expect(again.body.code).toBe('payment_fully_refunded');
    expect((await payment(p.id)).amountRefunded).toBe(100_000);
  });

  it('never lets concurrent partial refunds exceed the payment', async () => {
    const p = await createSucceededPayment(merchant, h.browser, { amount: 100_000 });
    const responses = await Promise.all(Array.from({ length: 6 }, () => refund(merchant, p.id, 30_000)));

    expect(responses.filter((r) => r.status === 201)).toHaveLength(3);
    expect(responses.filter((r) => r.status === 409)).toHaveLength(3);
    expect((await payment(p.id)).amountRefunded).toBe(90_000);
    await h.assertLedgerBalanced();
  });

  it('refunds only succeeded payments', async () => {
    const pending = await createPayment(merchant);
    const r = await refund(merchant, pending.id);

    expect(r.status).toBe(409);
    expect(r.body.code).toBe('payment_not_refundable');
  });

  it("treats another merchant's payment as not found", async () => {
    const p = await createSucceededPayment(merchant, h.browser);
    const other = (await h.createMerchant()).test;
    const r = await refund(other, p.id, 100);

    expect(r.status).toBe(404);
    expect((await payment(p.id)).amountRefunded).toBe(0);
  });

  it('is idempotent', async () => {
    const p = await createSucceededPayment(merchant, h.browser, { amount: 100_000 });
    const key = newKey();
    const first = await refund(merchant, p.id, 10_000, key);
    const retry = await refund(merchant, p.id, 10_000, key);
    const different = await refund(merchant, p.id, 20_000, key);
    const list = await merchant.json(`/api/refunds?paymentId=${p.id}`);

    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.id).toBe(first.body.id);
    expect(different.status).toBe(422);
    expect(list.items).toHaveLength(1);
  });

  it('returns the money and raises refund.failed when declined', async () => {
    const p = await createSucceededPayment(merchant, h.browser, { amount: 100_000, card: TestCards.RefundDeclined });
    const before = await balance();
    const r = await refund(merchant, p.id, 50_000);
    const events = await merchant.json('/api/events?type=refund.failed');

    expect(r.body.status).toBe('Failed');
    expect(r.body.failureReason).toBeTruthy();
    expect(await balance()).toEqual(before);
    expect((await payment(p.id)).amountRefunded).toBe(0);
    expect(events.items).toHaveLength(1);
    await h.assertLedgerBalanced();
  });

  it('leaves an unanswered refund pending until an operator resolves it', async () => {
    const p = await createSucceededPayment(merchant, h.browser, { amount: 100_000, card: TestCards.RefundNoResponse });
    const r = (await refund(merchant, p.id, 30_000)).body;
    const stuck = await h.admin.json('/api/admin/refunds/stuck?olderThanMinutes=0');
    const inTransit = await balance();
    const resolved = await h.admin.post(`/api/admin/refunds/${r.id}/resolve`, { succeeded: true, note: 'acquirer confirmed' });
    const again = await h.admin.post(`/api/admin/refunds/${r.id}/resolve`, { succeeded: false });

    expect(r.status).toBe('Pending');
    expect(stuck.map((x: { id: string }) => x.id)).toContain(r.id);
    expect(inTransit.pending).toBe(98_500 - 30_000); // already taken from the merchant while pending
    expect(resolved.body.status).toBe('Processed');
    expect(again.status).toBe(409);
    expect((await merchant.json('/api/events?type=refund.processed')).items).toHaveLength(1);
    await h.assertLedgerBalanced();
  });

  it('takes a refund after settlement from available', async () => {
    const p = await createSucceededPayment(merchant, h.browser, { amount: 100_000 });
    h.clock.advance(24 * HOUR);
    await h.runJob('settleBalances');
    await refund(merchant, p.id, 20_000);

    expect(await balance()).toEqual({ currency: 'NGN', pending: 0, available: 78_500 });
    await h.assertLedgerBalanced();
  });

  it('settles only what is left after a pending refund', async () => {
    const p = await createSucceededPayment(merchant, h.browser, { amount: 100_000 });
    await refund(merchant, p.id, 20_000);
    h.clock.advance(24 * HOUR);
    await h.runJob('settleBalances');

    const settlements = await merchant.json('/api/settlements');
    expect(settlements.items).toHaveLength(1);
    expect(settlements.items[0].amount).toBe(78_500);
    expect(await balance()).toEqual({ currency: 'NGN', pending: 0, available: 78_500 });
    await h.assertLedgerBalanced();
  });
});
