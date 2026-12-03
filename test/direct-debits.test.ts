import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Client, type Harness, HOUR, createHarness, newKey } from './support/harness.js';

let h: Harness;
let merchant: Client;
beforeAll(async () => (h = await createHarness()));
afterAll(() => h.close());
beforeEach(async () => (merchant = (await h.createMerchant()).test));

const Accounts = { Ok: '0123456789', NotFound: '0000000000', Closed: '0000000002', InsufficientFunds: '0000000003', NoResponse: '0000000006' };

const balance = async () => (await merchant.json('/api/balance')).find((b: { currency: string }) => b.currency === 'NGN');
const events = async (type: string) => (await merchant.json(`/api/events?type=${type}`)).items.map((e: { payload: unknown }) => e.payload);

const createMandate = (body: Record<string, unknown> = {}, key = newKey(), client: Client = merchant) =>
  client.post(
    '/api/mandates',
    {
      bankCode: '058',
      accountNumber: Accounts.Ok,
      customerEmail: 'ada@example.com',
      maxAmount: 1_000_000,
      reference: `sub-${crypto.randomUUID()}`,
      description: 'Gym membership',
      ...body,
    },
    { 'idempotency-key': key },
  );

/** Creates a mandate and has the (simulated) customer approve it. */
async function activeMandate(body: Record<string, unknown> = {}, client: Client = merchant) {
  const created = await createMandate(body, newKey(), client);
  if (created.status !== 201) throw new Error(`create mandate → ${created.status}: ${created.text}`);
  const approved = await client.post(`/api/mandates/${created.body.id}/simulate-authorization`, { approved: true });
  if (approved.status !== 200) throw new Error(`authorize → ${approved.status}: ${approved.text}`);
  return approved.body;
}

const debit = (mandateId: string, amount: number, reference?: string, key?: string) =>
  merchant.post(
    '/api/direct-debits',
    { mandateId, amount, reference: reference ?? `inv-${crypto.randomUUID()}`, narration: 'Gym Nov 2026' },
    { 'idempotency-key': key ?? newKey() },
  );

describe('mandates', () => {
  it('starts pending, with the account name from the bank', async () => {
    const r = await createMandate({ reference: 'sub-1001', metadata: { plan: 'gold' } });
    const now = h.clock.now().getTime();

    expect(r.status).toBe(201);
    expect(r.headers.location).toBe(`/api/mandates/${r.body.id}`);
    expect(r.body).toMatchObject({
      status: 'Pending',
      reference: 'sub-1001',
      accountName: 'TEST ACCOUNT 6789',
      bankName: 'Guaranty Trust Bank',
      currency: 'NGN',
      maxAmount: 1_000_000,
      metadata: { plan: 'gold' },
      endsAt: null,
      authorizedAt: null,
    });
    expect(r.body.code).toMatch(/^MDT[0-9]{12}$/);
    expect(new Date(r.body.authorizationExpiresAt).getTime()).toBe(now + 72 * HOUR);
    expect((await merchant.json(`/api/mandates/by-reference/sub-1001`)).id).toBe(r.body.id);
  });

  it('refuses accounts the bank does not know', async () => {
    const missing = await createMandate({ accountNumber: Accounts.NotFound });
    const badBank = await createMandate({ bankCode: '999' });

    expect([missing.status, missing.body.code]).toEqual([400, 'account_not_found']);
    expect([badBank.status, badBank.body.code]).toEqual([400, 'unknown_bank']);
  });

  it('validates the period and the amount', async () => {
    const now = h.clock.now().getTime();
    const backwards = await createMandate({ startsAt: new Date(now + 2 * HOUR).toISOString(), endsAt: new Date(now + HOUR).toISOString() });
    const zero = await createMandate({ maxAmount: 0 });

    expect([backwards.status, backwards.body.code]).toEqual([400, 'invalid_mandate_period']);
    expect([zero.status, zero.body.code]).toEqual([400, 'validation_failed']);
  });

  it('is idempotent, and references are unique', async () => {
    const key = newKey();
    const first = await createMandate({ reference: 'sub-x' }, key);
    const retry = await createMandate({ reference: 'sub-x' }, key);
    const reused = await createMandate({ reference: 'sub-x', maxAmount: 5 }, key);
    const duplicateReference = await createMandate({ reference: 'sub-x' });

    expect(retry.status).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.id).toBe(first.body.id);
    expect([reused.status, reused.body.code]).toEqual([422, 'idempotency_key_reused']);
    expect([duplicateReference.status, duplicateReference.body.code]).toEqual([409, 'reference_already_used']);
    expect((await merchant.json('/api/mandates')).total).toBe(1);
  });

  it('becomes active when the customer authorizes it, and says so by webhook', async () => {
    const mandate = await activeMandate();

    expect(mandate.status).toBe('Active');
    expect(mandate.authorizedAt).toBeTruthy();
    expect((await events('mandate.active')).map((e: { data: { id: string } }) => e.data.id)).toEqual([mandate.id]);
    expect((await merchant.json('/api/mandates?status=active')).items.map((m: { id: string }) => m.id)).toEqual([mandate.id]);
  });

  it('records a rejection, after which it cannot be authorized', async () => {
    const created = (await createMandate()).body;
    const rejected = await merchant.post(`/api/mandates/${created.id}/simulate-authorization`, { approved: false });
    const late = await merchant.post(`/api/mandates/${created.id}/simulate-authorization`, { approved: true });

    expect(rejected.body.status).toBe('Rejected');
    expect(rejected.body.statusReason).toBeTruthy();
    expect([late.status, late.body.code]).toEqual([409, 'invalid_mandate_state']);
    expect(await events('mandate.rejected')).toHaveLength(1);
  });

  it('expires if the customer never authorizes it', async () => {
    const created = (await createMandate()).body;
    const beforeWindow = await h.runJob('expireMandates');
    h.clock.advance(73 * HOUR);
    const swept = await h.runJob('expireMandates');
    const late = await merchant.post(`/api/mandates/${created.id}/simulate-authorization`, { approved: true });

    expect((await merchant.json(`/api/mandates/${created.id}`)).status).toBe('Expired');
    expect(swept).toBeGreaterThan(beforeWindow);
    expect([late.status, late.body.code]).toEqual([409, 'invalid_mandate_state']);
  });

  it('refuses a late authorization even before the sweep has run', async () => {
    const created = (await createMandate()).body;
    h.clock.advance(73 * HOUR);
    const late = await merchant.post(`/api/mandates/${created.id}/simulate-authorization`, { approved: true });

    expect([late.status, late.body.code]).toEqual([409, 'mandate_authorization_expired']);
    expect((await merchant.json(`/api/mandates/${created.id}`)).status).toBe('Expired');
  });

  it('can be cancelled by the merchant, once', async () => {
    const mandate = await activeMandate();
    const cancelled = await merchant.post(`/api/mandates/${mandate.id}/cancel`, { reason: 'Customer downgraded' });
    const again = await merchant.post(`/api/mandates/${mandate.id}/cancel`);

    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({ status: 'Cancelled', cancelledBy: 'merchant', statusReason: 'Customer downgraded' });
    expect(again.status).toBe(200);
    expect(again.body.cancelledAt).toBe(cancelled.body.cancelledAt);
    expect(await events('mandate.cancelled')).toHaveLength(1);
  });

  it('applies the bank network’s notifications once', async () => {
    const mandate = (await createMandate()).body;
    const notify = (event: string) =>
      h.admin.post('/api/admin/mandate-notifications', { mode: 'Test', mandateCode: mandate.code, event, reason: 'Customer request at branch' });

    const authorized = await notify('Authorized');
    const repeated = await notify('Authorized');
    const cancelled = await notify('Cancelled');
    const unknown = await h.admin.post('/api/admin/mandate-notifications', { mode: 'Test', mandateCode: 'MDT000000000000', event: 'Authorized' });
    const wrongMode = await h.admin.post('/api/admin/mandate-notifications', { mandateCode: mandate.code, event: 'Cancelled' });

    expect([authorized.status, authorized.body.status]).toEqual([200, 'Active']);
    expect([repeated.status, repeated.body.authorizedAt]).toEqual([200, authorized.body.authorizedAt]);
    expect(cancelled.body).toMatchObject({ status: 'Cancelled', cancelledBy: 'customer' });
    expect(unknown.status).toBe(404);
    expect(wrongMode.status).toBe(404); // defaults to Live; this is a test-mode mandate
    expect(await events('mandate.active')).toHaveLength(1);
  });

  it('simulates authorization only in test mode', async () => {
    const m = await h.createMerchant();
    await h.enableLive(m.id);
    const live = (await createMandate({}, newKey(), m.live)).body;
    const r = await m.live.post(`/api/mandates/${live.id}/simulate-authorization`, { approved: true });

    expect([r.status, r.body.code]).toEqual([400, 'test_mode_only']);
  });

  it("are invisible to other merchants and modes", async () => {
    const mandate = (await createMandate()).body;
    const other = await h.createMerchant();
    await h.enableLive(other.id);

    expect((await other.test.get(`/api/mandates/${mandate.id}`)).status).toBe(404);
    expect((await other.test.post(`/api/mandates/${mandate.id}/cancel`)).status).toBe(404);
    expect((await merchant.get('/api/mandates/not-a-uuid')).status).toBe(404);
  });
});

describe('direct debits', () => {
  it('collects from an active mandate into pending, net of the fee', async () => {
    const mandate = await activeMandate();
    const response = await debit(mandate.id, 500_000, 'inv-1');
    const queued = response.body;
    await h.runJob('dispatchDirectDebits');
    const collected = await merchant.json(`/api/direct-debits/${queued.id}`);

    expect(response.status).toBe(202);
    expect(response.headers.location).toBe(`/api/direct-debits/${queued.id}`);
    expect([queued.status, queued.fee]).toEqual(['Pending', null]);
    // NGN 5,000.00 at 1.5% = 75.00.
    expect(collected).toMatchObject({ status: 'Succeeded', amount: 500_000, fee: 7_500, netAmount: 492_500, narration: 'Gym Nov 2026' });
    expect(await balance()).toEqual({ currency: 'NGN', pending: 492_500, available: 0 });
    expect((await events('direct_debit.success')).map((e: { data: { id: string } }) => e.data.id)).toEqual([queued.id]);
    expect((await merchant.json('/api/direct-debits/verify/inv-1')).id).toBe(queued.id);
    expect(h.debits.sendsOf(queued.id)).toBe(1);
    await h.assertLedgerBalanced();
  });

  it('caps the fee', async () => {
    const mandate = await activeMandate({ maxAmount: 100_000_000 });
    const queued = (await debit(mandate.id, 100_000_000)).body;
    await h.runJob('dispatchDirectDebits');

    expect((await merchant.json(`/api/direct-debits/${queued.id}`)).fee).toBe(200_000); // ₦2,000
  });

  it('settles with everything else after the delay', async () => {
    const mandate = await activeMandate();
    const queued = (await debit(mandate.id, 500_000)).body;
    await h.runJob('dispatchDirectDebits');
    h.clock.advance(24 * HOUR);
    await h.runJob('settleBalances');

    const settlements = await merchant.json('/api/settlements');
    const history = await merchant.json('/api/balance/history');

    expect(await balance()).toEqual({ currency: 'NGN', pending: 0, available: 492_500 });
    expect(settlements.items[0]).toMatchObject({ amount: 492_500, paymentCount: 0, creditCount: 0, debitCount: 1 });
    expect((await merchant.json(`/api/direct-debits/${queued.id}`)).settlementId).toBe(settlements.items[0].id);
    expect(history.items).toContainEqual(expect.objectContaining({ kind: 'DirectDebit', sourceId: queued.id, account: 'pending', amount: 492_500 }));
    await h.assertLedgerBalanced();
  });

  it('refuses a mandate that is not active yet', async () => {
    const pending = (await createMandate()).body;
    const r = await debit(pending.id, 10_000);

    expect([r.status, r.body.code]).toEqual([409, 'mandate_not_active']);
  });

  it('refuses more than the mandate allows per debit', async () => {
    const mandate = await activeMandate({ maxAmount: 100_000 });
    const r = await debit(mandate.id, 100_001);
    const exact = await debit(mandate.id, 100_000);

    expect([r.status, r.body.code]).toEqual([409, 'amount_exceeds_mandate']);
    expect(exact.status).toBe(202);
  });

  it('respects the mandate’s start and end dates', async () => {
    const now = h.clock.now().getTime();
    const future = await activeMandate({ startsAt: new Date(now + 24 * HOUR).toISOString() });
    const ending = await activeMandate({ endsAt: new Date(now + 24 * HOUR).toISOString() });

    const early = await debit(future.id, 10_000);
    const inWindow = await debit(ending.id, 10_000);
    h.clock.advance(25 * HOUR);
    const late = await debit(ending.id, 10_000);
    const started = await debit(future.id, 10_000);

    expect([early.status, early.body.code]).toEqual([409, 'mandate_not_started']);
    expect(inWindow.status).toBe(202);
    expect([late.status, late.body.code]).toEqual([409, 'mandate_ended']);
    expect(started.status).toBe(202);
  });

  it('records a decline without moving money', async () => {
    const mandate = await activeMandate({ accountNumber: Accounts.InsufficientFunds });
    const queued = (await debit(mandate.id, 50_000)).body;
    await h.runJob('dispatchDirectDebits');
    const failed = await merchant.json(`/api/direct-debits/${queued.id}`);

    expect(failed).toMatchObject({ status: 'Failed', failureCode: 'insufficient_funds', fee: null, netAmount: null });
    expect(failed.failureMessage).toBeTruthy();
    expect(await merchant.json('/api/balance')).toEqual([]);
    expect(await events('direct_debit.failed')).toHaveLength(1);
    // A declined debit does not end the mandate; the merchant may try again later.
    expect((await merchant.json(`/api/mandates/${mandate.id}`)).status).toBe('Active');
  });

  it('never resends an unanswered debit; it waits for an operator', async () => {
    const mandate = await activeMandate({ accountNumber: Accounts.NoResponse });
    const queued = (await debit(mandate.id, 50_000)).body;
    await h.runJob('dispatchDirectDebits');
    const resent = await h.runJob('dispatchDirectDebits');
    const processing = await merchant.json(`/api/direct-debits/${queued.id}`);
    const stuck = await h.admin.json('/api/admin/direct-debits/stuck?olderThanMinutes=0');
    const resolved = await h.admin.post(`/api/admin/direct-debits/${queued.id}/resolve`, { succeeded: true, note: 'bank confirmed' });
    const resolvedAgain = await h.admin.post(`/api/admin/direct-debits/${queued.id}/resolve`, { succeeded: false });

    expect(resent).toBe(0);
    expect(processing.status).toBe('Processing');
    expect(h.debits.sendsOf(queued.id)).toBe(1);
    expect(stuck.map((d: { id: string }) => d.id)).toContain(queued.id);
    expect([resolved.status, resolved.body.status, resolved.body.fee]).toEqual([200, 'Succeeded', 750]);
    expect([resolvedAgain.status, resolvedAgain.body.code]).toEqual([409, 'direct_debit_not_processing']);
    expect((await balance()).pending).toBe(50_000 - 750);
    await h.assertLedgerBalanced();
  });

  it('refuses queued debits at dispatch once the mandate is cancelled, without sending them', async () => {
    const mandate = await activeMandate();
    const queued = (await debit(mandate.id, 50_000)).body;
    await merchant.post(`/api/mandates/${mandate.id}/cancel`);
    const afterCancel = await debit(mandate.id, 50_000);
    await h.runJob('dispatchDirectDebits');
    const refused = await merchant.json(`/api/direct-debits/${queued.id}`);

    expect([afterCancel.status, afterCancel.body.code]).toEqual([409, 'mandate_not_active']);
    expect(refused).toMatchObject({ status: 'Failed', failureCode: 'mandate_not_active' });
    expect(h.debits.sendsOf(queued.id)).toBe(0);
    expect(await events('direct_debit.failed')).toHaveLength(1);
    expect(await merchant.json('/api/balance')).toEqual([]);
  });

  it('is idempotent, and references are unique', async () => {
    const mandate = await activeMandate();
    const key = newKey();
    const first = await debit(mandate.id, 10_000, 'inv-x', key);
    const retry = await debit(mandate.id, 10_000, 'inv-x', key);
    const reused = await debit(mandate.id, 20_000, 'inv-x', key);
    const duplicateReference = await debit(mandate.id, 10_000, 'inv-x');

    expect(retry.status).toBe(202);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.id).toBe(first.body.id);
    expect(reused.status).toBe(422);
    expect(duplicateReference.status).toBe(409);
    expect((await merchant.json('/api/direct-debits')).total).toBe(1);
  });

  it('creates one debit for concurrent requests with the same key', async () => {
    const mandate = await activeMandate();
    const key = newKey();
    const responses = await Promise.all(Array.from({ length: 5 }, () => debit(mandate.id, 10_000, 'inv-race', key)));

    expect(responses.map((r) => r.status)).toEqual(Array(5).fill(202));
    expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
    expect((await merchant.json('/api/direct-debits')).total).toBe(1);
  });

  it('sends each debit once even with concurrent dispatchers', async () => {
    const mandate = await activeMandate();
    for (let i = 0; i < 6; i++) await debit(mandate.id, 10_000);

    await Promise.all([h.runJob('dispatchDirectDebits'), h.runJob('dispatchDirectDebits'), h.runJob('dispatchDirectDebits')]);
    const debits = await merchant.json(`/api/direct-debits?mandateId=${mandate.id}`);

    expect(debits.total).toBe(6);
    for (const d of debits.items) {
      expect(d.status).toBe('Succeeded');
      expect(h.debits.sendsOf(d.id)).toBe(1);
    }
    expect((await merchant.json('/api/events?type=direct_debit.success')).total).toBe(6);
    await h.assertLedgerBalanced();
  });

  it('filters by mandate and status', async () => {
    const a = await activeMandate();
    const b = await activeMandate({ accountNumber: Accounts.Closed });
    await debit(a.id, 10_000);
    await debit(b.id, 10_000);
    await h.runJob('dispatchDirectDebits');

    const ofA = await merchant.json(`/api/direct-debits?mandateId=${a.id}`);
    const failed = await merchant.json('/api/direct-debits?status=failed');

    expect(ofA.items.map((d: { mandateId: string }) => d.mandateId)).toEqual([a.id]);
    expect(failed.items.map((d: { mandateId: string; failureCode: string }) => [d.mandateId, d.failureCode])).toEqual([[b.id, 'account_closed']]);
  });

  it('cannot debit another merchant’s mandate', async () => {
    const other = await h.createMerchant();
    const theirs = await activeMandate({}, other.test);
    const r = await debit(theirs.id, 10_000);

    expect(r.status).toBe(404);
  });
});
