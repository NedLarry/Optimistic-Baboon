import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Bank, Logger } from '../src/application/ports.js';
import { RedisBankList, inferBankType, loadBanksFile } from '../src/infrastructure/banks.js';
import { type Client, type Harness, createHarness } from './support/harness.js';

const fileBanks = loadBanksFile(join(import.meta.dirname, '../src/banks.json'));

describe('the bank list file', () => {
  it.each([
    ['Guaranty Trust Bank', 'commercial'],
    ['Coronation Merchant Bank', 'commercial'],
    ['Above Only MFB', 'microfinance'],
    ['Petra Mircofinance Bank Plc', 'microfinance'],
    ['Kuda Bank', 'microfinance'],
    ['MTN Momo PSB', 'mobile_money'],
    ['HopePSB', 'mobile_money'],
    ['9mobile 9Payment Service Bank', 'mobile_money'],
    ['OPay Digital Services Limited (OPay)', 'mobile_money'],
    ['Parkway - ReadyCash', 'mobile_money'],
  ])('infers %s is %s', (name, type) => expect(inferBankType(name)).toBe(type));

  it('reads every bank in banks.json, in naira', () => {
    expect(fileBanks.length).toBe(164);
    expect(fileBanks).toContainEqual({ code: '058', name: 'Guaranty Trust Bank', currency: 'NGN', type: 'commercial' });
    expect(fileBanks).toContainEqual({ code: '00103', name: 'Globus Bank', currency: 'NGN', type: 'commercial' }); // leading zeros kept
  });

  it('lets an entry state its own type, and refuses a malformed file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'banks-'));
    const write = (name: string, content: string) => {
      writeFileSync(join(dir, name), content);
      return join(dir, name);
    };

    const typed = loadBanksFile(write('typed.json', JSON.stringify({ data: [{ code: '123', name: 'Plain Name', type: 'mobile_money' }] })));
    expect(typed[0]!.type).toBe('mobile_money');
    expect(() => loadBanksFile(write('bad-code.json', JSON.stringify({ data: [{ code: 'AB', name: 'X' }] })))).toThrow(/data\.0\.code/);
    expect(() => loadBanksFile(write('empty.json', JSON.stringify({ data: [] })))).toThrow(/no banks/);
    expect(() => loadBanksFile(write('broken.json', '{'))).toThrow(/Could not read/);
    expect(() => loadBanksFile(join(dir, 'missing.json'))).toThrow(/Could not read/);
  });
});

describe('RedisBankList without Redis', () => {
  it('serves the file, and warns once rather than on every request', async () => {
    const warnings: string[] = [];
    const logger: Logger = { info: () => {}, error: () => {}, warn: (_, m) => warnings.push(m) };
    const down = { get: () => Promise.reject(new Error('connection refused')), set: () => Promise.reject(new Error('connection refused')) };
    const list = new RedisBankList(down as never, fileBanks, logger);

    expect(await list.list()).toEqual(fileBanks);
    expect(await list.list()).toEqual(fileBanks);
    expect(warnings).toHaveLength(1);
  });

  it('gives up on a Redis that does not answer', async () => {
    const hung = { get: () => new Promise(() => {}), set: () => new Promise(() => {}) };
    const list = new RedisBankList(hung as never, fileBanks, { info: () => {}, warn: () => {}, error: () => {} }, 50);

    expect(await list.list()).toEqual(fileBanks);
  });
});

describe('GET /api/banks', () => {
  let h: Harness;
  let merchant: Client;
  const redis = () => h.container.redis.client;
  const cached = async (): Promise<Bank[] | null> => {
    const raw = await redis().get(RedisBankList.Key);
    return raw === null ? null : JSON.parse(raw);
  };

  beforeAll(async () => (h = await createHarness()));
  afterAll(() => h.close());
  beforeEach(async () => {
    merchant = (await h.createMerchant()).test;
    await h.container.banks.seed(); // each test starts from the file's list
  });

  it('is written to Redis from banks.json when the application starts', async () => {
    expect(await cached()).toEqual(fileBanks);
  });

  it('is public, while account-name lookup still needs a secret key', async () => {
    const anonymous = await h.browser.get('/api/banks');
    const lookup = await h.browser.get('/api/banks/resolve?bankCode=058&accountNumber=0123456789');
    const recipients = await h.browser.get('/api/transfer-recipients');

    expect(anonymous.status).toBe(200);
    expect(anonymous.body).toEqual(fileBanks);
    expect(anonymous.headers['cache-control']).toBe('public, max-age=300');
    expect([lookup.status, recipients.status]).toEqual([401, 401]);
  });

  it('lists every bank, filtered by type on request', async () => {
    const all = await merchant.json('/api/banks');
    const mobileMoney = await merchant.json('/api/banks?type=mobile_money');

    expect(all).toEqual(fileBanks);
    expect(mobileMoney.length).toBeGreaterThan(0);
    expect(mobileMoney.every((b: Bank) => b.type === 'mobile_money')).toBe(true);
    expect(await merchant.json('/api/banks?currency=USD')).toEqual([]);
  });

  it('is served from Redis, and so is every check of a bank code', async () => {
    await redis().set(RedisBankList.Key, JSON.stringify([{ code: '777', name: 'Redis Only Bank', currency: 'NGN', type: 'commercial' }]));

    const listed = await merchant.json('/api/banks');
    const recipient = await merchant.post('/api/transfer-recipients', { bankCode: '777', accountNumber: '0123456789' });
    const gone = await merchant.post('/api/transfer-recipients', { bankCode: '058', accountNumber: '0123456789' });

    expect(listed.map((b: Bank) => b.name)).toEqual(['Redis Only Bank']);
    expect([recipient.status, recipient.body.bankName]).toEqual([201, 'Redis Only Bank']);
    expect([gone.status, gone.body.code]).toEqual([400, 'unknown_bank']);
  });

  it('is written back from the file when the key is missing or unreadable', async () => {
    await redis().del(RedisBankList.Key);
    expect(await merchant.json('/api/banks')).toEqual(fileBanks);
    expect(await cached()).toEqual(fileBanks);

    await redis().set(RedisBankList.Key, 'not json');
    expect(await merchant.json('/api/banks')).toEqual(fileBanks);
    expect(await cached()).toEqual(fileBanks);
  });
});

describe('when Redis is unreachable', () => {
  let h: Harness;
  let started: number;

  beforeAll(async () => {
    const t = Date.now();
    h = await createHarness({ REDIS_URL: 'redis://127.0.0.1:1' });
    started = Date.now() - t;
  });
  afterAll(() => h.close());

  it('starts anyway, without waiting long', () => {
    expect(started).toBeLessThan(10_000);
  });

  it('serves the list from the file, and payouts still validate bank codes', async () => {
    const merchant = (await h.createMerchant()).test;
    const banks = await merchant.get('/api/banks');
    const recipient = await merchant.post('/api/transfer-recipients', { bankCode: '058', accountNumber: '0123456789' });

    expect(banks.status).toBe(200);
    expect(banks.body).toEqual(fileBanks);
    expect([recipient.status, recipient.body.bankName]).toEqual([201, 'Guaranty Trust Bank']);
  });
});
