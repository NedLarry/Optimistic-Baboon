import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Client, type Harness, HOUR, TestCards, createHarness, createPayment, createSucceededPayment, newKey, pay } from './support/harness.js';

let h: Harness;
let merchant: Client;
beforeAll(async () => (h = await createHarness()));
afterAll(() => h.close());
beforeEach(async () => (merchant = (await h.createMerchant()).test));

const balance = async (currency = 'NGN') => (await merchant.json('/api/balance')).find((b: { currency: string }) => b.currency === currency);

describe('ledger', () => {
  it('credits a succeeded payment to pending, net of the fee', async () => {
    // NGN 1,500.00: 1.5% = 22.50, under the 2,500 flat-fee threshold.
    const payment = await createSucceededPayment(merchant, h.browser, { amount: 150_000 });

    expect(payment.fee).toBe(2_250);
    expect(payment.netAmount).toBe(147_750);
    expect(await balance()).toEqual({ currency: 'NGN', pending: 147_750, available: 0 });
    await h.assertLedgerBalanced();
  });

  it('applies the flat fee above the threshold and caps the total', async () => {
    const mid = await createSucceededPayment(merchant, h.browser, { amount: 1_000_000 }); // 1.5% + ₦100
    const big = await createSucceededPayment(merchant, h.browser, { amount: 100_000_000 }); // capped at ₦2,000

    expect(mid.fee).toBe(15_000 + 10_000);
    expect(big.fee).toBe(200_000);
  });

  it('leaves the balance alone for failed or pending payments', async () => {
    const declined = await createPayment(merchant);
    await pay(h.browser, declined, TestCards.Declined);
    await createPayment(merchant);

    expect(await merchant.json('/api/balance')).toEqual([]);
  });

  it('settles pending into available after the delay', async () => {
    const first = await createSucceededPayment(merchant, h.browser, { amount: 150_000 });
    const second = await createSucceededPayment(merchant, h.browser, { amount: 1_000_000 });

    await h.runJob('settleBalances');
    const beforeDelay = await balance();
    h.clock.advance(24 * HOUR);
    await h.runJob('settleBalances');
    const afterDelay = await balance();

    const settlements = await merchant.json('/api/settlements');
    const settled = await merchant.json(`/api/payments/${first.id}`);
    const net = first.netAmount + second.netAmount;

    expect(beforeDelay).toEqual({ currency: 'NGN', pending: net, available: 0 });
    expect(afterDelay).toEqual({ currency: 'NGN', pending: 0, available: net });
    expect(settlements.items).toHaveLength(1);
    expect([settlements.items[0].amount, settlements.items[0].paymentCount]).toEqual([net, 2]);
    expect(settled.settlementId).toBe(settlements.items[0].id);
    expect(await h.runJob('settleBalances')).toBe(0); // nothing settles twice
    await h.assertLedgerBalanced();
  });

  it('shows each movement in the history with the running balance', async () => {
    const payment = await createSucceededPayment(merchant, h.browser, { amount: 150_000 });
    h.clock.advance(24 * HOUR);
    await h.runJob('settleBalances');

    const history = await merchant.json('/api/balance/history');

    expect(history.total).toBe(3);
    const charge = history.items.find((l: { kind: string }) => l.kind === 'Charge');
    expect([charge.sourceId, charge.account, charge.amount, charge.balanceAfter]).toEqual([payment.id, 'pending', 147_750, 147_750]);
    expect(history.items).toContainEqual(expect.objectContaining({ kind: 'Settlement', account: 'pending', amount: -147_750, balanceAfter: 0 }));
    expect(history.items).toContainEqual(expect.objectContaining({ kind: 'Settlement', account: 'available', amount: 147_750 }));
  });

  it('counts every one of many concurrent charges', async () => {
    const payments = await Promise.all(Array.from({ length: 10 }, () => createPayment(merchant, { amount: 100_000 })));
    const results = await Promise.all(payments.map((p) => pay(h.browser, p, TestCards.Approved)));

    expect(results.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect((await balance()).pending).toBe(10 * (100_000 - 1_500));
    await h.assertLedgerBalanced();
  });

  it('keeps balances separate by currency and mode', async () => {
    const m = await h.createMerchant();
    await h.enableLive(m.id);
    await createSucceededPayment(m.test, h.browser, { amount: 10_000, currency: 'USD' });
    await createSucceededPayment(m.test, h.browser, { amount: 150_000, currency: 'NGN' });

    const test = await m.test.json('/api/balance');
    const live = await m.live.json('/api/balance');

    expect(test.map((b: { currency: string }) => b.currency)).toEqual(['NGN', 'USD']);
    expect(test.find((b: { currency: string }) => b.currency === 'USD').pending).toBe(10_000 - 390);
    expect(live).toEqual([]);
  });

  it('refuses a currency without a fee schedule', async () => {
    const r = await merchant.post('/api/payments', { amount: 100, currency: 'EUR', reference: 'eur', customerEmail: 'c@x.io' }, { 'idempotency-key': newKey() });

    expect(r.status).toBe(400);
    expect(r.body.code).toBe('unsupported_currency');
  });
});
