import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Client, type Harness, HOUR, createHarness, createSucceededPayment, newKey } from './support/harness.js';

const Fee = 5_000; // NGN 50 per transfer

let h: Harness;
let merchant: Client;
beforeAll(async () => (h = await createHarness()));
afterAll(() => h.close());
beforeEach(async () => (merchant = (await h.createMerchant()).test));

const balance = async () => (await merchant.json('/api/balance')).find((b: { currency: string }) => b.currency === 'NGN');

/** Collects a payment and settles it, leaving its net amount available. */
async function fund(amount = 150_000): Promise<number> {
  const payment = await createSucceededPayment(merchant, h.browser, { amount });
  h.clock.advance(24 * HOUR);
  await h.runJob('settleBalances');
  return payment.netAmount;
}

async function recipient(accountNumber = '0123456789', client: Client = merchant) {
  const r = await client.post('/api/transfer-recipients', { bankCode: '058', accountNumber });
  if (r.status !== 201) throw new Error(`${r.status}: ${r.text}`);
  return r.body;
}

const transfer = (recipientId: string, amount: number, reference?: string, key?: string) =>
  merchant.post(
    '/api/transfers',
    { recipientId, amount, reference: reference ?? `tr-${crypto.randomUUID()}`, reason: 'payout' },
    { 'idempotency-key': key ?? newKey() },
  );

describe('payouts', () => {
  it('lists banks and resolves account names', async () => {
    const banks = await merchant.json('/api/banks');
    const resolved = await merchant.json('/api/banks/resolve?bankCode=058&accountNumber=0123456789');
    const missing = await merchant.get('/api/banks/resolve?bankCode=058&accountNumber=0000000000');
    const badBank = await merchant.get('/api/banks/resolve?bankCode=999&accountNumber=0123456789');

    expect(banks).toContainEqual(expect.objectContaining({ code: '058', name: 'Guaranty Trust Bank' }));
    expect([resolved.bankName, resolved.accountName]).toEqual(['Guaranty Trust Bank', 'TEST ACCOUNT 6789']);
    expect(missing.body.code).toBe('account_not_found');
    expect(badBank.body.code).toBe('unknown_bank');
  });

  it('filters banks by type', async () => {
    const microfinance = await merchant.json('/api/banks?type=microfinance');
    const mobileMoney = await merchant.json('/api/banks?type=mobile_money');

    expect(microfinance).toContainEqual(expect.objectContaining({ code: '50211', name: 'Kuda Bank' }));
    expect(microfinance.every((b: { type: string }) => b.type === 'microfinance')).toBe(true);
    expect(mobileMoney).toContainEqual(expect.objectContaining({ code: '999992', name: 'OPay Digital Services Limited (OPay)' }));
  });

  it('takes a recipient name from the bank', async () => {
    const r = await recipient();
    expect([r.bankCode, r.accountName]).toEqual(['058', 'TEST ACCOUNT 6789']);
    expect(await merchant.json('/api/transfer-recipients')).toHaveLength(1);
  });

  it('never pays out pending funds', async () => {
    await createSucceededPayment(merchant, h.browser);
    const r = await transfer((await recipient()).id, 10_000);

    expect(r.status).toBe(409);
    expect(r.body.code).toBe('insufficient_balance');
  });

  it('reserves funds, then succeeds on dispatch', async () => {
    const available = await fund();
    const response = await transfer((await recipient()).id, 50_000);
    const queued = response.body;
    const reserved = await balance();
    await h.runJob('dispatchTransfers');
    const sent = await merchant.json(`/api/transfers/${queued.id}`);

    expect(response.status).toBe(202);
    expect([queued.status, queued.fee]).toEqual(['Pending', Fee]);
    expect(reserved.available).toBe(available - 50_000 - Fee);
    expect(sent.status).toBe('Succeeded');
    expect((await balance()).available).toBe(available - 50_000 - Fee);
    expect((await merchant.json('/api/events?type=transfer.success')).items).toHaveLength(1);
    expect((await merchant.json(`/api/transfers/verify/${sent.reference}`)).id).toBe(sent.id);
    await h.assertLedgerBalanced();
  });

  it('returns the amount and the fee when a transfer fails', async () => {
    const available = await fund();
    const queued = (await transfer((await recipient('0000000002')).id, 50_000)).body;
    await h.runJob('dispatchTransfers');
    const failed = await merchant.json(`/api/transfers/${queued.id}`);

    expect(failed.status).toBe('Failed');
    expect(failed.failureReason).toBeTruthy();
    expect((await balance()).available).toBe(available);
    expect((await merchant.json('/api/events?type=transfer.failed')).items).toHaveLength(1);
    await h.assertLedgerBalanced();
  });

  it('never resends an unanswered transfer; it waits for an operator', async () => {
    const available = await fund();
    const queued = (await transfer((await recipient('0000000005')).id, 50_000)).body;
    await h.runJob('dispatchTransfers');
    const resent = await h.runJob('dispatchTransfers');
    const stuck = await h.admin.json('/api/admin/transfers/stuck?olderThanMinutes=0');
    const resolved = await h.admin.post(`/api/admin/transfers/${queued.id}/resolve`, { succeeded: false, note: 'bank says not paid' });

    expect(resent).toBe(0);
    expect(h.payouts.sendsOf(queued.id)).toBe(1);
    expect(stuck.map((t: { id: string }) => t.id)).toContain(queued.id);
    expect(resolved.body.status).toBe('Failed');
    expect((await balance()).available).toBe(available);
    await h.assertLedgerBalanced();
  });

  it('cannot be overdrawn by concurrent transfers', async () => {
    const available = await fund(); // 147,750
    const r = await recipient();
    const responses = await Promise.all(Array.from({ length: 5 }, () => transfer(r.id, 50_000)));
    const accepted = responses.filter((x) => x.status === 202).length;

    expect(accepted).toBe(Math.floor(available / (50_000 + Fee)));
    expect(responses.filter((x) => x.status !== 202).every((x) => x.status === 409)).toBe(true);
    expect((await balance()).available).toBe(available - accepted * (50_000 + Fee));
  });

  it('sends each transfer once even with concurrent dispatchers', async () => {
    await fund(1_000_000);
    const r = await recipient();
    for (let i = 0; i < 6; i++) await transfer(r.id, 10_000);

    await Promise.all([h.runJob('dispatchTransfers'), h.runJob('dispatchTransfers'), h.runJob('dispatchTransfers')]);
    const transfers = await merchant.json('/api/transfers');

    // The dispatcher serves every merchant, so assert on this one's transfers only.
    expect(transfers.total).toBe(6);
    for (const t of transfers.items) {
      expect(t.status).toBe('Succeeded');
      expect(h.payouts.sendsOf(t.id)).toBe(1);
    }
    expect((await merchant.json('/api/events?type=transfer.success')).total).toBe(6);
    await h.assertLedgerBalanced();
  });

  it('is idempotent, and references are unique', async () => {
    await fund();
    const r = await recipient();
    const key = newKey();
    const first = await transfer(r.id, 10_000, 'payout-1', key);
    const retry = await transfer(r.id, 10_000, 'payout-1', key);
    const reused = await transfer(r.id, 20_000, 'payout-1', key);
    const duplicateReference = await transfer(r.id, 10_000, 'payout-1');

    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.id).toBe(first.body.id);
    expect(reused.status).toBe(422);
    expect(duplicateReference.status).toBe(409);
    expect((await merchant.json('/api/transfers')).total).toBe(1);
  });

  it('refuses deleted or foreign recipients', async () => {
    await fund();
    const deleted = await recipient();
    expect((await merchant.delete(`/api/transfer-recipients/${deleted.id}`)).status).toBe(204);
    const foreign = await recipient('0123456789', (await h.createMerchant()).test);

    expect((await transfer(deleted.id, 1_000)).status).toBe(404);
    expect((await transfer(foreign.id, 1_000)).status).toBe(404);
  });

  it('saves a recipient for bank details once and reuses it', async () => {
    await fund();
    const toBank = (amount: number) =>
      merchant.post(
        '/api/transfers',
        { bankCode: '50211', accountNumber: '1234567890', amount, reference: `tr-${crypto.randomUUID()}` },
        { 'idempotency-key': newKey() },
      );
    const first = (await toBank(10_000)).body;
    const second = (await toBank(20_000)).body;
    await h.runJob('dispatchTransfers');
    const recipients = await merchant.json('/api/transfer-recipients');

    expect(recipients).toHaveLength(1);
    expect([recipients[0].bankName, recipients[0].accountName]).toEqual(['Kuda Bank', 'TEST ACCOUNT 7890']);
    expect(first.recipientId).toBe(recipients[0].id);
    expect(second.recipientId).toBe(recipients[0].id);
    expect((await merchant.json(`/api/transfers/${first.id}`)).status).toBe('Succeeded');
  });

  it.each([
    [true, true], // both a recipient and bank details
    [false, false], // neither
  ])('needs exactly one destination (recipient %s, bank details %s)', async (withRecipient, withBankDetails) => {
    await fund();
    const r = await recipient();
    const response = await merchant.post(
      '/api/transfers',
      {
        recipientId: withRecipient ? r.id : null,
        bankCode: withBankDetails ? '058' : null,
        accountNumber: withBankDetails ? '0123456789' : null,
        amount: 1_000,
        reference: `tr-${crypto.randomUUID()}`,
      },
      { 'idempotency-key': newKey() },
    );
    expect(response.status).toBe(400);
  });

  it('refuses an account the bank does not know', async () => {
    await fund();
    const r = await merchant.post(
      '/api/transfers',
      { bankCode: '058', accountNumber: '0000000000', amount: 1_000, reference: 'nobody' },
      { 'idempotency-key': newKey() },
    );
    expect(r.body.code).toBe('account_not_found');
  });
});
