import { describe, expect, it } from 'vitest';
import { Redacted, isSensitive, redactToJson } from '../src/application/audit-redactor.js';
import { CardDetails } from '../src/application/card-details.js';
import { ApiKeys } from '../src/application/crypto.js';
import { requestFingerprint } from '../src/application/fingerprint.js';
import { Fees, WebhookOptions } from '../src/application/options.js';
import { loadConfig } from '../src/config.js';
import { ConflictError, DomainError } from '../src/domain/common.js';
import { DirectDebit, Mandate } from '../src/domain/direct-debits.js';
import { LedgerAccount, LedgerEntry, type LedgerAccountType, ledgerKey } from '../src/domain/ledger.js';
import { Payment } from '../src/domain/payments.js';
import { isPublicAddress } from '../src/infrastructure/network-guard.js';
import { HttpWebhookSender } from '../src/infrastructure/webhook-sender.js';

const Now = new Date('2026-01-01T12:00:00Z');
const plus = (ms: number) => new Date(Now.getTime() + ms);

describe('payment state machine', () => {
  const newPayment = (expiresAt = plus(3_600_000)) =>
    Payment.create({
      merchantId: crypto.randomUUID(),
      mode: 'Test',
      idempotencyKey: 'key',
      requestHash: 'a'.repeat(64),
      amount: 1000,
      currency: 'NGN',
      reference: 'ref',
      description: null,
      customerEmail: 'c@example.com',
      callbackUrl: null,
      metadata: null,
      expiresAt,
      checkoutToken: 't'.repeat(43),
      now: Now,
    });

  it('goes Pending → Processing → Succeeded and sets paidAt', () => {
    const p = newPayment();
    p.markProcessing('card', 'visa', '4242', Now);
    p.markSucceeded('ref', 0, plus(2_000));
    expect(p.status).toBe('Succeeded');
    expect(p.paidAt).toEqual(plus(2_000));
  });

  it('records the reason when failed', () => {
    const p = newPayment();
    p.markProcessing('card', 'visa', '4242', Now);
    p.markFailed('ref', 'card_declined', 'Declined by issuer', Now);
    expect([p.status, p.failureCode]).toEqual(['Failed', 'card_declined']);
  });

  it.each<[string, (p: Payment) => void]>([
    ['Pending → Succeeded', (p) => p.markSucceeded('ref', 0, Now)],
    ['Pending → Failed', (p) => p.markFailed('ref', 'x', 'x', Now)],
    ['Processing → Abandoned', (p) => (p.markProcessing('card', 'visa', '4242', Now), p.abandon(Now))],
    ['Processing → Expired', (p) => (p.markProcessing('card', 'visa', '4242', Now), p.expire(Now))],
    ['Succeeded → Failed', (p) => (p.markProcessing('card', 'visa', '4242', Now), p.markSucceeded('ref', 0, Now), p.markFailed('ref', 'x', 'x', Now))],
    ['Abandoned → Processing', (p) => (p.abandon(Now), p.markProcessing('card', 'visa', '4242', Now))],
    ['Expired → Expired', (p) => (p.expire(Now), p.expire(Now))],
  ])('rejects %s as a conflict', (_, move) => {
    try {
      move(newPayment());
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConflictError);
      expect((e as ConflictError).code).toBe('invalid_payment_state');
    }
  });

  it('refuses to start processing after expiry', () => {
    const p = newPayment(plus(5 * 60_000));
    expect(() => p.markProcessing('card', 'visa', '4242', plus(5 * 60_000))).toThrow(expect.objectContaining({ code: 'payment_expired' }));
    expect(p.status).toBe('Pending');
  });
});

describe('ledger', () => {
  const merchant = crypto.randomUUID();
  const account = (type: LedgerAccountType) => LedgerAccount.open(ledgerKey(merchant, 'Test', 'NGN', type), Now);

  it.each([
    [150_000, 2_250], // 1.5%, below the flat-fee threshold
    [1_000_000, 25_000], // 1.5% + NGN 100
    [20_000_000, 200_000], // capped at NGN 2,000
    [1, 0], // rounds half up: 0.015 → 0
    [34, 1], // 0.51 → 1
  ])('charges NGN %s a fee of %s', (amount, fee) => expect(new Fees().chargeFee(amount, 'NGN')).toBe(fee));

  it('never charges a fee above the amount', () => {
    const fees = Fees.withOverrides({ XOF: { flat: 500 } });
    expect(fees.chargeFee(100, 'XOF')).toBe(100);
  });

  it('rejects unbalanced lines', () => {
    expect(() => LedgerEntry.post('Charge', crypto.randomUUID(), merchant, [[account('ProcessorClearing'), -100], [account('MerchantPending'), 99]], Now)).toThrow(
      /sum to zero/,
    );
  });

  it('refuses to take a merchant below zero', () => {
    const available = account('MerchantAvailable');
    expect(() => LedgerEntry.post('Payout', crypto.randomUUID(), merchant, [[available, -1], [account('PayoutsInTransit'), 1]], Now)).toThrow(
      expect.objectContaining({ code: 'insufficient_balance' }),
    );
    expect(available.balance).toBe(0);
  });

  it('updates merchant balances but not platform ones', () => {
    const clearing = account('ProcessorClearing');
    const pending = account('MerchantPending');
    const entry = LedgerEntry.post('Charge', crypto.randomUUID(), merchant, [[clearing, -1000], [pending, 985], [account('PlatformFees'), 15]], Now);

    expect(entry.lines).toHaveLength(3);
    expect(pending.balance).toBe(985);
    expect(clearing.balance).toBe(0); // platform balances are summed from lines, not cached
    expect(entry.lines.find((l) => l.accountId === clearing.id)!.balanceAfter).toBeNull();
  });
});

describe('mandate state machine', () => {
  const hour = 3_600_000;
  const newMandate = (overrides: Partial<Parameters<typeof Mandate.create>[0]> = {}) =>
    Mandate.create({
      merchantId: crypto.randomUUID(),
      mode: 'Test',
      code: 'MDT000000000001',
      reference: 'sub-1',
      idempotencyKey: 'key',
      requestHash: 'a'.repeat(64),
      customerEmail: 'ada@example.com',
      accountName: 'ADA OBI',
      bankCode: '058',
      bankName: 'Guaranty Trust Bank',
      accountNumber: '0123456789',
      currency: 'NGN',
      maxAmount: 10_000,
      startsAt: null,
      endsAt: null,
      description: null,
      metadata: null,
      authorizationExpiresAt: plus(72 * hour),
      now: Now,
      ...overrides,
    });

  it('can only be debited once authorized, within its limit and period', () => {
    const m = newMandate({ endsAt: plus(48 * hour) });
    expect(m.debitRefusal(1, Now)?.code).toBe('mandate_not_active');

    m.authorize(plus(hour));
    expect(m.debitRefusal(10_000, plus(hour))).toBeNull();
    expect(m.debitRefusal(10_001, plus(hour))?.code).toBe('amount_exceeds_mandate');
    expect(m.debitRefusal(1, plus(48 * hour))?.code).toBe('mandate_ended');
    expect(() => m.ensureCanDebit(10_001, plus(hour))).toThrow(ConflictError);
  });

  it('refuses debits before its start date', () => {
    const m = newMandate({ startsAt: plus(24 * hour) });
    m.authorize(Now);
    expect(m.debitRefusal(1, plus(hour))?.code).toBe('mandate_not_started');
    expect(m.debitRefusal(1, plus(24 * hour))).toBeNull();
  });

  it('cannot be authorized after its window, or after leaving Pending', () => {
    expect(() => newMandate().authorize(plus(72 * hour))).toThrow(/time allowed/);
    const rejected = newMandate();
    rejected.reject('declined', Now);
    expect(() => rejected.authorize(Now)).toThrow(ConflictError);
    expect(() => rejected.cancel('merchant', null, Now)).toThrow(ConflictError);
  });

  it('records who cancelled it', () => {
    const m = newMandate();
    m.authorize(Now);
    m.cancel('customer', 'at the branch', plus(hour));
    expect([m.status, m.cancelledBy, m.statusReason, m.cancelledAt]).toEqual(['Cancelled', 'customer', 'at the branch', plus(hour)]);
    expect(m.debitRefusal(1, plus(hour))?.code).toBe('mandate_not_active');
  });

  it('rejects an impossible period, amount or email', () => {
    expect(() => newMandate({ startsAt: plus(2 * hour), endsAt: plus(hour) })).toThrow(DomainError);
    expect(() => newMandate({ endsAt: Now })).toThrow(DomainError);
    expect(() => newMandate({ maxAmount: 0 })).toThrow(DomainError);
    expect(() => newMandate({ customerEmail: 'nope' })).toThrow(DomainError);
  });

  it('takes debits through Pending → Processing → Succeeded, once', () => {
    const m = newMandate();
    m.authorize(Now);
    const d = DirectDebit.create({ mandate: m, amount: 5_000, reference: 'inv-1', narration: null, idempotencyKey: 'k', requestHash: 'h', now: Now });
    expect(() => d.markSucceeded('ref', 75, Now)).toThrow(ConflictError);
    d.markProcessing(Now);
    d.markSucceeded('ref', 75, plus(1_000));
    expect([d.status, d.fee, d.netAmount, d.completedAt]).toEqual(['Succeeded', 75, 4_925, plus(1_000)]);
    expect(() => d.markFailed(null, 'x', 'y', Now)).toThrow(ConflictError);
  });

  it.each([
    [500_000, 7_500], // 1.5%
    [100, 2], // 1.5 rounds half up
    [100_000_000, 200_000], // capped at ₦2,000
  ])('charges a NGN %s direct debit a fee of %s', (amount, fee) => expect(new Fees().directDebitFee(amount, 'NGN')).toBe(fee));
});

describe('audit redaction', () => {
  it.each(['password', 'refreshToken', 'RefreshToken', 'current_pin', 'newPin', 'apiKey', 'api-key', 'card', 'cardNumber', 'CVV', 'token', 'webhookSecret'])(
    'treats %s as sensitive',
    (name) => expect(isSensitive(name)).toBe(true),
  );

  it.each(['description', 'shipping', 'pinnacle', 'reference', 'amount', 'idempotencyKey', 'accountNumber'])('keeps %s', (name) =>
    expect(isSensitive(name)).toBe(false),
  );

  it('redacts nested objects, arrays and dictionary keys', () => {
    const json = redactToJson({
      request: { amount: 100, metadata: { order: '1', customerPin: '1234' }, items: [{ name: 'a', secretCode: 's3cr3t' }] },
      card: { number: '4242424242424242', cvv: '123' },
    })!;

    expect(json).not.toContain('1234');
    expect(json).not.toContain('s3cr3t');
    expect(json).not.toContain('4242424242424242');
    expect(json).toContain('"order":"1"');
    expect(json).toContain('"amount":100');
    expect(json).toContain(`"card":"${Redacted}"`);
  });
});

describe('webhook network guard', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1'])(
    'treats %s as not public',
    (address) => expect(isPublicAddress(address)).toBe(false),
  );

  it.each(['8.8.8.8', '172.32.0.1', '2001:4860:4860::8888'])('treats %s as public', (address) => expect(isPublicAddress(address)).toBe(true));

  it('refuses to connect to loopback, by address or by name', async () => {
    const sender = new HttpWebhookSender(new WebhookOptions(undefined, 2, 1, false));
    const byAddress = await sender.send('http://127.0.0.1:9/', '{}', {});
    const byName = await sender.send('http://localhost:9/', '{}', {});
    await sender.close();

    expect(byAddress.error).toContain('public address');
    expect(byName.error).toContain('public address');
    expect(byAddress.statusCode).toBeNull();
  });
});

describe('cards', () => {
  it('detects brands and keeps the number out of serialisation', () => {
    const card = CardDetails.parse('4242-4242 4242 4242', 12, 40, '123', Now);
    expect([card.brand, card.last4]).toEqual(['visa', '4242']);
    expect(JSON.stringify({ card })).not.toContain('4242424242424242');
    expect(String(card)).toBe('visa ****4242');
    expect(CardDetails.parse('5555 5555 5555 4444', 1, 2030, '123', Now).brand).toBe('mastercard');
  });

  it('accepts a card through the end of its expiry month', () => {
    expect(() => CardDetails.parse('4242424242424242', 1, 26, '123', Now)).not.toThrow();
    expect(() => CardDetails.parse('4242424242424242', 12, 25, '123', Now)).toThrow(DomainError);
  });
});

describe('keys and fingerprints', () => {
  it('parses key prefixes without touching the database', () => {
    expect(ApiKeys.parse('sk_live_abcdefghijklmnop')).toEqual({ kind: 'Secret', mode: 'Live' });
    expect(ApiKeys.parse('pk_test_abcdefghijklmnop')).toEqual({ kind: 'Public', mode: 'Test' });
    expect(ApiKeys.parse('xx_test_abcdefghijklmnop')).toBeNull();
    expect(ApiKeys.parse('sk_test_')).toBeNull();
  });

  it('fingerprints dictionaries independently of key order, and absent equal to null', () => {
    expect(requestFingerprint({ a: 1, m: { x: '1', y: '2' } })).toBe(requestFingerprint({ a: 1, m: { y: '2', x: '1' } }));
    expect(requestFingerprint({ a: 1, b: undefined })).toBe(requestFingerprint({ a: 1, b: null }));
    expect(requestFingerprint({ a: 'NGN' })).not.toBe(requestFingerprint({ a: 'ngn' }));
  });
});

describe('configuration', () => {
  const base = { DATABASE_URL: 'postgresql://x', REDIS_URL: 'redis://x' };

  it('replaces the default retry schedule with a configured one', () => {
    const config = loadConfig({ ...base, WEBHOOKS_RETRY_SCHEDULE_SECONDS: '10,20' });
    expect(config.webhooks.retryScheduleSeconds).toEqual([10, 20]);
    expect(config.webhooks.maxAttempts).toBe(3);
  });

  it('defaults to 8 attempts', () => expect(new WebhookOptions().maxAttempts).toBe(8));

  it('merges fee overrides into the defaults', () => {
    const { fees } = loadConfig({ ...base, FEES: '{"NGN":{"percentBps":100},"GHS":{"percentBps":195}}' });
    expect(fees.for('NGN').percentBps).toBe(100);
    expect(fees.for('NGN').flat).toBe(10_000); // untouched fields keep their default
    expect(fees.for('USD').percentBps).toBe(390);
    expect(fees.for('GHS').percentBps).toBe(195);
  });

  it('disables the admin API without a long enough key', () => {
    expect(loadConfig(base).adminApiKey).toBeNull();
    expect(loadConfig({ ...base, ADMIN_API_KEY: 'short' }).adminApiKey).toBeNull();
  });

  it('refuses the example admin key in production', () => {
    const example = 'dev-admin-key-not-for-production-0123456789';
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', ADMIN_API_KEY: example })).toThrow(/development example key/);
    expect(loadConfig({ ...base, NODE_ENV: 'development', ADMIN_API_KEY: example }).adminApiKey).toBe(example);
    expect(loadConfig({ ...base, NODE_ENV: 'production', ADMIN_API_KEY: 'a'.repeat(43) }).adminApiKey).toBe('a'.repeat(43));
  });

  it('refuses private-network webhooks in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', WEBHOOKS_ALLOW_PRIVATE_NETWORKS: 'true' })).toThrow(/production/);
  });

  it('reports every invalid setting', () => {
    expect(() => loadConfig({ RATE_LIMIT_GLOBAL: 'lots' })).toThrow(/DATABASE_URL[\s\S]*REDIS_URL[\s\S]*RATE_LIMIT_GLOBAL/);
  });
});
