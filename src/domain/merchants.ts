import { DomainError, type Fields, type Mode, isBlank, newId } from './common.js';

/** A business that accepts payments through Instantly. */
export class Merchant {
  static readonly MaxNameLength = 200;
  static readonly MaxEmailLength = 320;

  id!: string;
  name!: string;
  email!: string;
  /**
   * Live keys are issued at sign-up but refused until the merchant is activated (in practice,
   * after KYC). Test mode works from the start.
   */
  liveEnabled!: boolean;
  createdAt!: Date;

  static restore(props: Fields<Merchant>): Merchant {
    return Object.assign(new Merchant(), props);
  }

  static create(name: string, email: string, now: Date): Merchant {
    if (isBlank(name) || name.length > Merchant.MaxNameLength)
      throw new DomainError(`Name must be between 1 and ${Merchant.MaxNameLength} characters.`);
    if (isBlank(email) || email.length > Merchant.MaxEmailLength || !email.includes('@'))
      throw new DomainError('A valid email address is required.');

    return Merchant.restore({
      id: newId(now),
      name: name.trim(),
      email: email.trim(),
      liveEnabled: false,
      createdAt: now,
    });
  }

  enableLive(): void {
    this.liveEnabled = true;
  }

  canUse(mode: Mode): boolean {
    return mode === 'Test' || this.liveEnabled;
  }
}

/**
 * `Secret` (`sk_`): server-side key with full API access; must never reach a browser.
 * `Public` (`pk_`): safe to embed client-side; grants no API access on its own.
 */
export type ApiKeyKind = 'Secret' | 'Public';

/**
 * An API credential. Only a SHA-256 hash of the key is stored: the plaintext is shown once
 * at creation and cannot be recovered. A fast hash is appropriate here (unlike passwords)
 * because keys carry 192 bits of randomness and cannot be brute-forced.
 */
export class ApiKey {
  static readonly HashLength = 64;

  id!: string;
  merchantId!: string;
  mode!: Mode;
  kind!: ApiKeyKind;
  /** Lowercase hex SHA-256 of the full key. */
  keyHash!: string;
  /** The last four characters of the key, for telling keys apart in listings. */
  last4!: string;
  createdAt!: Date;
  revokedAt!: Date | null;

  static restore(props: Omit<Fields<ApiKey>, 'isActive'>): ApiKey {
    return Object.assign(new ApiKey(), props);
  }

  static create(merchantId: string, mode: Mode, kind: ApiKeyKind, keyHash: string, last4: string, now: Date): ApiKey {
    if (keyHash.length !== ApiKey.HashLength) throw new DomainError('Key hash must be a SHA-256 hex digest.');
    return ApiKey.restore({
      id: newId(now),
      merchantId,
      mode,
      kind,
      keyHash,
      last4,
      createdAt: now,
      revokedAt: null,
    });
  }

  get isActive(): boolean {
    return this.revokedAt === null;
  }

  revoke(now: Date): void {
    this.revokedAt ??= now;
  }
}
