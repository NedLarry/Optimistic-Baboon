import { v7 as uuidv7 } from 'uuid';

/**
 * Thrown when an operation would violate a domain invariant. Maps to 400.
 * `code` is a stable, machine-readable identifier clients can branch on.
 */
export class DomainError extends Error {
  constructor(
    message: string,
    readonly code: string = 'invalid_request',
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

/** The request is valid but conflicts with the current state of a resource. Maps to 409. */
export class ConflictError extends DomainError {
  constructor(code: string, message: string) {
    super(message, code);
    this.name = 'ConflictError';
  }
}

/** The resource does not exist, or belongs to a different merchant or mode. Maps to 404. */
export class NotFoundError extends DomainError {
  constructor(message: string) {
    super(message, 'not_found');
    this.name = 'NotFoundError';
  }
}

/**
 * Test and live are two separate worlds. Every merchant-owned record carries the mode it
 * was created in, and a key for one mode can never see the other's data.
 */
export type Mode = 'Test' | 'Live';
export const Modes: readonly Mode[] = ['Test', 'Live'];

export const keySegment = (mode: Mode): string => (mode === 'Live' ? 'live' : 'test');

/** A time-ordered id (UUIDv7) stamped with the application clock, like `Guid.CreateVersion7(now)`. */
export const newId = (now: Date): string => uuidv7({ msecs: now.getTime() });

/** Shared rules for amounts, which are always integers in the currency's minor unit. */
export const Money = {
  /**
   * Ceiling for a single transaction (1 billion major units). A sanity bound, not a business
   * limit, and low enough that fee arithmetic stays well inside JavaScript's safe integers.
   */
  MaxAmount: 100_000_000_000,

  ensureValidAmount(amount: number, what = 'Amount'): void {
    if (!Number.isSafeInteger(amount)) throw new DomainError(`${what} must be a whole number of minor units.`);
    if (amount <= 0) throw new DomainError(`${what} must be greater than zero.`);
    if (amount > Money.MaxAmount) throw new DomainError(`${what} must not exceed ${Money.MaxAmount}.`);
  },

  ensureValidCurrency(currency: string | null | undefined): void {
    if (currency == null || !/^[A-Z]{3}$/.test(currency))
      throw new DomainError('Currency must be a three-letter uppercase ISO 4217 code.');
  },
};

/** Merchant-supplied key/value pairs stored with a resource and echoed back verbatim. */
export const Metadata = {
  MaxEntries: 20,
  MaxKeyLength: 40,
  MaxValueLength: 500,

  normalize(metadata: Record<string, string> | null | undefined): Record<string, string> | null {
    if (metadata == null) return null;
    const entries = Object.entries(metadata);
    if (entries.length === 0) return null;
    if (entries.length > Metadata.MaxEntries)
      throw new DomainError(`Metadata can have at most ${Metadata.MaxEntries} entries.`);

    for (const [key, value] of entries) {
      if (key.trim().length === 0 || key.length > Metadata.MaxKeyLength)
        throw new DomainError(`Metadata keys must be between 1 and ${Metadata.MaxKeyLength} characters.`);
      if (typeof value !== 'string' || value.length > Metadata.MaxValueLength)
        throw new DomainError(`Metadata values must be at most ${Metadata.MaxValueLength} characters.`);
    }
    return { ...metadata };
  },
};

export const isBlank = (value: string | null | undefined): boolean => value == null || value.trim().length === 0;

/** Truncates to at most `max` characters. */
export const truncate = (value: string, max: number): string => (value.length > max ? value.slice(0, max) : value);

export const addMs = (date: Date, ms: number): Date => new Date(date.getTime() + ms);

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** An email check as lenient as .NET's [EmailAddress]: one '@', not first or last. */
export const looksLikeEmail = (value: string): boolean => {
  const at = value.indexOf('@');
  return at > 0 && at === value.lastIndexOf('@') && at < value.length - 1;
};

/** The data properties of an entity class: what a repository loads and saves. */
export type Fields<T> = { [K in keyof T as T[K] extends (...args: never[]) => unknown ? never : K]: T[K] };
