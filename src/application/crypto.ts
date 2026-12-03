import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Mode } from '../domain/common.js';
import { keySegment } from '../domain/common.js';
import type { ApiKeyKind } from '../domain/merchants.js';

export const sha256Hex = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

/** 256 random bits as 43 URL-safe characters. */
export const newSecureToken = (): string => randomBytes(32).toString('base64url');

/** A uniformly random integer in [min, max). */
export const randomIntBelow = (min: number, max: number): number => randomInt(min, max);

/** Compares two strings in constant time, whatever their lengths (both are hashed first). */
export const fixedTimeEquals = (a: string, b: string): boolean =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

/**
 * Key format: `{sk|pk}_{test|live}_{32 url-safe random characters}`. The prefix makes a leaked
 * key's type and mode obvious at a glance (and to secret scanners).
 */
export const ApiKeys = {
  generate(mode: Mode, kind: ApiKeyKind): { plaintext: string; hash: string; last4: string } {
    const random = randomBytes(24).toString('base64url'); // 192 bits → 32 characters
    const plaintext = `${kind === 'Secret' ? 'sk' : 'pk'}_${keySegment(mode)}_${random}`;
    return { plaintext, hash: ApiKeys.hash(plaintext), last4: plaintext.slice(-4) };
  },

  hash: (key: string): string => sha256Hex(key),

  /** Reads the kind and mode from a key's prefix without touching the database. */
  parse(key: string | null | undefined): { mode: Mode; kind: ApiKeyKind } | null {
    if (key == null || key.length < 10 || key.length > 100) return null;
    const first = key.indexOf('_');
    const second = first < 0 ? -1 : key.indexOf('_', first + 1);
    if (second < 0 || second === key.length - 1) return null;

    const kindPart = key.slice(0, first);
    const modePart = key.slice(first + 1, second);
    const kind: ApiKeyKind | null = kindPart === 'sk' ? 'Secret' : kindPart === 'pk' ? 'Public' : null;
    const mode: Mode | null = modePart === 'test' ? 'Test' : modePart === 'live' ? 'Live' : null;
    return kind && mode ? { kind, mode } : null;
  },
};

/**
 * `Instantly-Signature: t=1700000000,v1=<hex>[,v1=<hex>]` where each v1 is
 * HMAC-SHA256(secret, "{t}.{raw body}"). Signing the timestamp lets receivers reject replays
 * of old deliveries; one v1 per active secret makes rotation seamless.
 */
export const WebhookSignature = {
  header: 'Instantly-Signature',

  compute: (secret: string, timestamp: number, body: string): string =>
    createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex'),

  headerValue: (secrets: string[], timestamp: number, body: string): string =>
    `t=${timestamp},` + secrets.map((s) => `v1=${WebhookSignature.compute(s, timestamp, body)}`).join(','),

  /**
   * What a receiver should do: recompute with its secret, compare in constant time, and reject
   * timestamps outside `toleranceSeconds`.
   */
  verify(headerValue: string, secret: string, body: string, now: Date, toleranceSeconds: number): boolean {
    let timestamp: number | null = null;
    const signatures: string[] = [];
    for (const part of headerValue.split(',')) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const [k, v] = [part.slice(0, eq), part.slice(eq + 1)];
      if (k === 't' && /^-?[0-9]+$/.test(v)) timestamp = Number(v);
      else if (k === 'v1') signatures.push(v);
    }

    if (timestamp === null || Math.abs(Math.floor(now.getTime() / 1000) - timestamp) > toleranceSeconds) return false;

    const expected = Buffer.from(WebhookSignature.compute(secret, timestamp, body), 'ascii');
    return signatures.some((s) => {
      const actual = Buffer.from(s, 'ascii');
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    });
  },
};
