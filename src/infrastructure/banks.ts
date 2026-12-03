import { readFileSync } from 'node:fs';
import { createClient } from 'redis';
import { z } from 'zod';
import { type AccountNameLookup, type Bank, type BankDirectory, BankTypes, type Logger } from '../application/ports.js';

// ---------------------------------------------------------------------------------------
// The bank list file
// ---------------------------------------------------------------------------------------

const bankTypes = [BankTypes.Commercial, BankTypes.Microfinance, BankTypes.MobileMoney] as const;

const bankFile = z.object({
  data: z
    .array(
      z.object({
        code: z.string().regex(/^[0-9]{3,6}$/, 'A bank code is 3 to 6 digits.'),
        name: z.string().trim().min(1).max(200),
        /** Optional: overrides the type inferred from the name. */
        type: z.enum(bankTypes).optional(),
      }),
    )
    .min(1, 'The list has no banks.'),
});

const mobileMoney = /PSB\b|payment service bank|\bmomo\b|\b(opay|palmpay|paga|gomoney|kongapay|pocket app|eyowo|readycash)\b/i;
// Microfinance banks whose name doesn't say so.
const microfinance = /\bMFB\b|micro\s*finance|mircofinance|\b(kuda|carbon|tangerine money)\b/i;

/**
 * The file has no bank type, so it is inferred from the name: payment service banks and wallets
 * are `mobile_money`, microfinance banks `microfinance`, and everything else — commercial,
 * merchant and mortgage banks, finance companies — `commercial`. A guess: an entry in the file
 * can state its `type` to correct it.
 */
export function inferBankType(name: string): string {
  if (mobileMoney.test(name)) return BankTypes.MobileMoney;
  if (microfinance.test(name)) return BankTypes.Microfinance;
  return BankTypes.Commercial;
}

/** Reads and validates the bank list. Every bank in it is Nigerian, so in naira. */
export function loadBanksFile(path: string, currency = 'NGN'): Bank[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`Could not read the bank list at ${path}: ${(error as Error).message}`);
  }
  const parsed = bankFile.safeParse(raw);
  if (!parsed.success)
    throw new Error(`The bank list at ${path} is invalid:\n${parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`);

  return parsed.data.data.map((b) => ({ code: b.code, name: b.name, currency, type: b.type ?? inferBankType(b.name) }));
}

// ---------------------------------------------------------------------------------------
// Redis
// ---------------------------------------------------------------------------------------

/**
 * One Redis connection for the process. Commands never queue while it is down: they fail at
 * once, so a caller can fall back instead of hanging. It reconnects in the background, and an
 * outage is logged when it starts and when it ends rather than on every retry.
 */
export class RedisConnection {
  readonly client;
  private down = false;

  constructor(url: string, logger: Logger) {
    this.client = createClient({
      url,
      disableOfflineQueue: true,
      socket: { connectTimeout: 2_000, reconnectStrategy: (retries) => Math.min(100 * 2 ** retries, 5_000) },
    });
    this.client.on('error', (err: unknown) => {
      if (this.down) return;
      this.down = true;
      logger.warn({ err }, 'Redis is unreachable; retrying in the background');
    });
    this.client.on('ready', () => {
      if (this.down) logger.info({}, 'Redis is reachable again');
      this.down = false;
    });
    // Resolves once connected; until then it keeps retrying, and commands fail fast.
    this.client.connect().catch(() => {});
  }

  /** Waits up to `timeoutMs` for the connection; true if it is ready. */
  async ready(timeoutMs: number): Promise<boolean> {
    if (this.client.isReady) return true;
    return new Promise((resolve) => {
      const done = (value: boolean) => {
        clearTimeout(timer);
        this.client.off('ready', onReady);
        resolve(value);
      };
      const onReady = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      this.client.on('ready', onReady);
    });
  }

  async close(): Promise<void> {
    if (this.client.isReady) await this.client.close().catch(() => this.client.destroy());
    else if (this.client.isOpen) this.client.destroy();
  }
}

type KeyValueStore = Pick<RedisConnection['client'], 'get' | 'set'>;

const cachedList = z.array(z.object({ code: z.string(), name: z.string(), currency: z.string(), type: z.string() }));

/**
 * The bank list, served from Redis. `banks.json` is its source: it is written to Redis when the
 * application starts (so an edited file takes effect on restart) and again whenever the key is
 * found missing or unreadable (Redis restarted empty, or was flushed). If Redis can't be reached
 * the list is served from the file, so payouts and mandates keep working through an outage.
 */
export class RedisBankList {
  static readonly Key = 'instantly:banks';
  private static readonly WarnEveryMs = 60_000;
  private lastWarning = 0;

  constructor(
    private readonly redis: KeyValueStore,
    private readonly fromFile: readonly Bank[],
    private readonly logger: Logger,
    private readonly timeoutMs = 1_000,
  ) {}

  /** Replaces the list in Redis with the file's. False if Redis couldn't be written. */
  async seed(): Promise<boolean> {
    try {
      await this.write();
      return true;
    } catch (err) {
      this.warn(err, 'Could not write the bank list to Redis; it will be written on first use');
      return false;
    }
  }

  async list(): Promise<Bank[]> {
    try {
      const cached = await withTimeout(this.redis.get(RedisBankList.Key), this.timeoutMs);
      if (cached != null) {
        const parsed = cachedList.safeParse(safeJson(cached));
        if (parsed.success) return parsed.data;
        this.logger.warn({ key: RedisBankList.Key }, 'The bank list in Redis is unreadable; rewriting it from the file');
      }
      await this.write();
      return [...this.fromFile];
    } catch (err) {
      this.warn(err, 'Redis is unavailable; serving the bank list from the file');
      return [...this.fromFile];
    }
  }

  private async write(): Promise<void> {
    await withTimeout(this.redis.set(RedisBankList.Key, JSON.stringify(this.fromFile)), this.timeoutMs);
  }

  /** At most once a minute: during an outage every request would otherwise log. */
  private warn(err: unknown, message: string): void {
    const now = Date.now();
    if (now - this.lastWarning < RedisBankList.WarnEveryMs) return;
    this.lastWarning = now;
    this.logger.warn({ err }, message);
  }
}

/** The bank directory: the list from Redis, account names from the bank network. */
export class ListedBankDirectory implements BankDirectory {
  constructor(
    private readonly banks: Pick<RedisBankList, 'list'>,
    private readonly names: AccountNameLookup,
  ) {}

  async listBanks(currency: string): Promise<Bank[]> {
    return (await this.banks.list()).filter((b) => b.currency === currency);
  }

  resolveAccountName(...args: Parameters<AccountNameLookup['resolveAccountName']>) {
    return this.names.resolveAccountName(...args);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Redis did not answer within ${ms} ms.`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
