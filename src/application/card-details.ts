import { DomainError } from '../domain/common.js';

/**
 * Card details as typed by the customer. They exist only for the duration of the request:
 * they are passed to the processor and discarded. Nothing here is persisted or logged except
 * `brand` and `last4`.
 */
export class CardDetails {
  // Private fields: not enumerable, so JSON.stringify and loggers can't see the number.
  readonly #number: string;
  readonly #cvv: string;

  private constructor(
    number: string,
    readonly expiryMonth: number,
    readonly expiryYear: number,
    cvv: string,
  ) {
    this.#number = number;
    this.#cvv = cvv;
  }

  get number(): string {
    return this.#number;
  }

  get cvv(): string {
    return this.#cvv;
  }

  get last4(): string {
    return this.#number.slice(-4);
  }

  get brand(): string {
    return detectBrand(this.#number);
  }

  /** Strips spaces and dashes and rejects anything that cannot be a real card. */
  static parse(number: string | null | undefined, expiryMonth: number, expiryYear: number, cvv: string | null | undefined, now: Date): CardDetails {
    const digits = (number ?? '').replace(/[ -]/g, '');

    if (!/^[0-9]{12,19}$/.test(digits) || !passesLuhn(digits))
      throw new DomainError('The card number is invalid.', 'invalid_card_number');

    if (!Number.isInteger(expiryMonth) || expiryMonth < 1 || expiryMonth > 12)
      throw new DomainError('The expiry month is invalid.', 'invalid_expiry');

    const year = expiryYear < 100 ? 2000 + expiryYear : expiryYear;
    const nowYear = now.getUTCFullYear();
    const nowMonth = now.getUTCMonth() + 1;
    // A card is valid through the last day of its expiry month.
    if (!Number.isInteger(year) || year < nowYear || (year === nowYear && expiryMonth < nowMonth) || year > nowYear + 20)
      throw new DomainError('The card has expired.', 'expired_card');

    if (cvv == null || !/^[0-9]{3,4}$/.test(cvv)) throw new DomainError('The security code is invalid.', 'invalid_cvv');

    return new CardDetails(digits, expiryMonth, year, cvv);
  }

  // Overridden so card data can never leak through a log line or error message.
  toString(): string {
    return `${this.brand} ****${this.last4}`;
  }

  toJSON(): string {
    return this.toString();
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `CardDetails(${this.toString()})`;
  }
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double && (d *= 2) > 9) d -= 9;
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function detectBrand(digits: string): string {
  if (digits.startsWith('5061') || digits.startsWith('5078') || digits.startsWith('650')) return 'verve';
  if (digits[0] === '4') return 'visa';
  const two = Number(digits.slice(0, 2));
  const four = Number(digits.slice(0, 4));
  if ((two >= 51 && two <= 55) || (four >= 2221 && four <= 2720)) return 'mastercard';
  if (two === 34 || two === 37) return 'amex';
  return 'unknown';
}
