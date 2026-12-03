import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DomainError } from '../src/domain/common.js';
import { Nuban } from '../src/domain/virtual-accounts.js';
import { type Client, type Harness, HOUR, type Merchant, WebhookReceiver, createHarness, createSucceededPayment } from './support/harness.js';

let h: Harness;
let m: Merchant;
let client: Client;
beforeAll(async () => (h = await createHarness()));
afterAll(() => h.close());
beforeEach(async () => {
  m = await h.createMerchant('Baboon Loans');
  client = m.test;
});

async function create(reference?: string, name = 'Ada Obi', c: Client = client) {
  const r = await c.post('/api/virtual-accounts', {
    accountReference: reference ?? `user-${crypto.randomUUID()}`,
    customerName: name,
    customerEmail: 'ada@example.com',
  });
  if (r.status >= 300) throw new Error(`${r.status}: ${r.text}`);
  return r.body;
}

const credit = (accountId: string, amount: number, sessionId?: string, c: Client = client) =>
  c.post(`/api/virtual-accounts/${accountId}/simulate-credit`, { amount, sessionId, senderName: 'OBI ADA', narration: 'wallet top-up' });

const balance = async (c: Client = client) => (await c.json('/api/balance')).find((b: { currency: string }) => b.currency === 'NGN');

describe('virtual accounts', () => {
  it("issues a valid NUBAN under the merchant's name", async () => {
    const account = await create('user-42');

    expect(Nuban.isValid(account.bankCode, account.accountNumber)).toBe(true);
    expect([account.bankCode, account.bankName, account.currency, account.status]).toEqual(['999', 'Instantly Test Bank', 'NGN', 'Active']);
    expect(account.accountName).toBe('Baboon Loans/Ada Obi');
    expect(account.accountReference).toBe('user-42');
  });

  it('is idempotent by account reference', async () => {
    const first = await client.post('/api/virtual-accounts', { accountReference: 'user-7', customerName: 'Ada Obi' });
    const again = await client.post('/api/virtual-accounts', { accountReference: 'user-7', customerName: 'Ada Obi' });
    const clash = await client.post('/api/virtual-accounts', { accountReference: 'user-7', customerName: 'Someone Else' });
    const byReference = await client.json('/api/virtual-accounts/by-reference/user-7');

    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    expect(clash.status).toBe(409);
    expect(byReference.id).toBe(first.body.id);
  });

  it('charges the fee and credits pending', async () => {
    const account = await create();
    const r = await credit(account.id, 500_000); // NGN 5,000: 1% = NGN 50

    expect(r.status).toBe(201);
    expect([r.body.amount, r.body.fee, r.body.netAmount]).toEqual([500_000, 5_000, 495_000]);
    expect([r.body.accountNumber, r.body.accountReference, r.body.senderName]).toEqual([account.accountNumber, account.accountReference, 'OBI ADA']);
    expect(await balance()).toEqual({ currency: 'NGN', pending: 495_000, available: 0 });
    await h.assertLedgerBalanced();
  });

  it('caps the fee', async () => {
    const account = await create();
    const r = await credit(account.id, 10_000_000); // NGN 100,000
    expect(r.body.fee).toBe(30_000); // 1% would be NGN 1,000; capped at NGN 300
  });

  it('raises a webhook naming the customer', async () => {
    const url = WebhookReceiver.newUrl();
    await client.put('/api/webhooks/endpoint', { url });
    const account = await create('user-hook');
    await credit(account.id, 250_000);
    await h.runJob('deliverWebhooks');

    const delivered = h.webhooks.receivedAt(url);
    expect(delivered).toHaveLength(1);
    const body = JSON.parse(delivered[0]!.body);
    expect(body.type).toBe('virtual_account.credited');
    expect(body.data.accountReference).toBe('user-hook');
    expect(body.data.amount).toBe(250_000);
    expect(body.data.accountNumber).toBe(account.accountNumber);
    expect(body.data.sessionId).toBeTruthy();
  });

  it('credits a repeated bank notification once', async () => {
    const account = await create();
    const first = await credit(account.id, 100_000, '000015260101120000123456789012');
    const repeat = await credit(account.id, 100_000, '000015260101120000123456789012');

    expect(first.status).toBe(201);
    expect(repeat.status).toBe(200);
    expect(repeat.body.id).toBe(first.body.id);
    expect((await balance()).pending).toBe(99_000);
  });

  it('credits concurrent repeat notifications once', async () => {
    const account = await create();
    const session = `S${crypto.randomUUID().replaceAll('-', '')}`;
    const responses = await Promise.all(Array.from({ length: 10 }, () => credit(account.id, 100_000, session)));

    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.every((r) => r.status < 300)).toBe(true);
    expect((await balance()).pending).toBe(99_000);
    expect((await client.json(`/api/virtual-accounts/${account.id}/credits`)).total).toBe(1);
    await h.assertLedgerBalanced();
  });

  it('refuses a reused session id for a different amount', async () => {
    const account = await create();
    await credit(account.id, 100_000, 'dup-session');
    const r = await credit(account.id, 900_000, 'dup-session');

    expect(r.status).toBe(409);
    expect(r.body.code).toBe('session_id_reused');
    expect((await balance()).pending).toBe(99_000);
  });

  it('refuses transfers to a deactivated account until reactivated', async () => {
    const account = await create();
    await client.post(`/api/virtual-accounts/${account.id}/deactivate`);
    const refused = await credit(account.id, 100_000);
    await client.post(`/api/virtual-accounts/${account.id}/reactivate`);
    const accepted = await credit(account.id, 100_000);

    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('virtual_account_inactive');
    expect(accepted.status).toBe(201);
  });

  it('takes live credits from the bank, not the simulator', async () => {
    await h.enableLive(m.id);
    const account = await create(undefined, 'Ada Obi', m.live);
    const simulated = await credit(account.id, 100_000, undefined, m.live);
    const fromBank = await h.admin.post('/api/admin/inbound-transfers', {
      mode: 'Live',
      accountNumber: account.accountNumber,
      amount: 100_000,
      sessionId: `NIP${crypto.randomUUID().replaceAll('-', '')}`,
      senderName: 'OBI ADA',
      senderBankName: 'Guaranty Trust Bank',
    });

    expect(simulated.status).toBe(400);
    expect(simulated.body.code).toBe('test_mode_only');
    expect(fromBank.status).toBe(201);
    expect((await balance(m.live)).pending).toBe(99_000);
  });

  it('treats a bank notification for an unknown or other-mode account as not found', async () => {
    const testAccount = await create();
    const unknown = await h.admin.post('/api/admin/inbound-transfers', { mode: 'Live', accountNumber: '0000000000', amount: 100, sessionId: 'x1' });
    const wrongMode = await h.admin.post('/api/admin/inbound-transfers', { mode: 'Live', accountNumber: testAccount.accountNumber, amount: 100, sessionId: 'x2' });

    expect(unknown.status).toBe(404);
    expect(wrongMode.status).toBe(404);
  });

  it('settles credits together with card payments', async () => {
    const payment = await createSucceededPayment(client, h.browser, { amount: 150_000 }); // net 147,750
    const account = await create();
    await credit(account.id, 500_000); // net 495,000
    h.clock.advance(24 * HOUR);
    await h.runJob('settleBalances');

    const settlements = (await client.json('/api/settlements')).items;
    const credits = (await client.json('/api/virtual-account-credits')).items;

    expect(settlements).toHaveLength(1);
    expect(credits).toHaveLength(1);
    expect([settlements[0].amount, settlements[0].paymentCount, settlements[0].creditCount]).toEqual([payment.netAmount + 495_000, 1, 1]);
    expect(credits[0].settlementId).toBe(settlements[0].id);
    expect(await balance()).toEqual({ currency: 'NGN', pending: 0, available: payment.netAmount + 495_000 });
    await h.assertLedgerBalanced();
  });

  it("hides another merchant's account", async () => {
    const account = await create();
    const other = (await h.createMerchant()).test;

    expect((await other.get(`/api/virtual-accounts/${account.id}`)).status).toBe(404);
    expect((await credit(account.id, 100, undefined, other)).status).toBe(404);
    expect((await other.json('/api/virtual-accounts')).total).toBe(0);
  });
});

describe('NUBAN', () => {
  // The worked example in the CBN's NUBAN specification.
  it('matches the CBN example', () => expect(Nuban.checkDigit('011', '000001457')).toBe(9));

  it('validates created numbers, and no altered digit validates', () => {
    const number = Nuban.create('999', '123456789');
    expect(Nuban.isValid('999', number)).toBe(true);
    for (let i = 0; i < 10; i++) {
      const altered = number.slice(0, i) + String((Number(number[i]) + 1) % 10) + number.slice(i + 1);
      expect(Nuban.isValid('999', altered), `altering digit ${i}`).toBe(false);
    }
  });

  it.each([
    ['99', '123456789'],
    ['999', '12345678'],
    ['99a', '123456789'],
  ])('rejects malformed input %s/%s', (bankCode, serial) => {
    expect(() => Nuban.checkDigit(bankCode, serial)).toThrow(DomainError);
  });
});
