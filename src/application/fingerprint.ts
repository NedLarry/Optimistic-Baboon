import { sha256Hex } from './crypto.js';

/**
 * A stable fingerprint of a request, so a retried request can be told apart from a different
 * request that reuses the same idempotency key. The comparison is strict: any change to any
 * field (including letter case) is a different request. Fields are hashed in a fixed order,
 * absent and null are the same, and dictionary keys are sorted so the same key/value pairs
 * always fingerprint the same way whatever order the client sent them in.
 */
export function requestFingerprint(fields: Record<string, unknown>): string {
  return sha256Hex(JSON.stringify(Object.keys(fields).map((k) => [k, canonical(fields[k])])));
}

function canonical(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.keys(obj)
      .sort()
      .map((k) => [k, canonical(obj[k])]);
  }
  return value;
}
