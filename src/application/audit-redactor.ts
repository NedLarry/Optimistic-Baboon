/**
 * Removes sensitive values from a request before it is stored in the audit log.
 *
 * Matching is by the words of a property name, not by a list of known fields: an allowlist
 * silently misses every new field. `refreshToken`, `CurrentPin` and `card` are all caught
 * without anyone remembering to add them, while `description` is not caught just for containing
 * "pin" as letters. The walk covers nested objects, arrays and dictionary keys, so metadata is
 * redacted the same way.
 */
export const Redacted = '[REDACTED]';

const sensitiveWords = new Set([
  'password', 'passphrase', 'pin', 'token', 'secret', 'otp', 'cvv', 'cvc',
  'credential', 'credentials', 'card', 'pan', 'authorization', 'signature', 'bvn', 'nin',
]);

// Multi-word terms can never match a single word ("apiKey" splits into "api" + "key"), so they
// are also compared against the whole name with separators removed.
const sensitiveNames = new Set([
  'apikey', 'secretkey', 'privatekey', 'accesstoken', 'refreshtoken', 'cardnumber', 'securitycode',
]);

// Splits camelCase, PascalCase, snake_case and kebab-case into words: "refreshToken" →
// "refresh", "Token"; "CVV2" → "CVV", "2"; "card_number" → "card", "number".
const words = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+/g;

export function isSensitive(name: string): boolean {
  if (sensitiveNames.has(name.replace(/[_-]/g, '').toLowerCase())) return true;
  return (name.match(words) ?? []).some((w) => sensitiveWords.has(w.toLowerCase()));
}

/** Serialises `value` and replaces every sensitive property's value. */
export function redactToJson(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return JSON.stringify(scrub(JSON.parse(JSON.stringify(value)) as unknown));
}

function scrub(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(scrub);
  if (node !== null && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) out[key] = isSensitive(key) ? Redacted : scrub(value);
    return out;
  }
  return node;
}
