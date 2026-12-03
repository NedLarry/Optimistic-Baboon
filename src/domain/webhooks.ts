import { DAY, DomainError, type Fields, type Mode, addMs, newId, truncate } from './common.js';

export const EventTypes = {
  ChargeSuccess: 'charge.success',
  ChargeFailed: 'charge.failed',
  RefundProcessed: 'refund.processed',
  RefundFailed: 'refund.failed',
  TransferSuccess: 'transfer.success',
  TransferFailed: 'transfer.failed',
  VirtualAccountCredited: 'virtual_account.credited',
  MandateActive: 'mandate.active',
  MandateRejected: 'mandate.rejected',
  MandateCancelled: 'mandate.cancelled',
  DirectDebitSuccess: 'direct_debit.success',
  DirectDebitFailed: 'direct_debit.failed',
} as const;

/**
 * Where a merchant receives events for one mode. The signing secret must be stored recoverably
 * (it is needed to sign every delivery), unlike API keys.
 */
export class WebhookEndpoint {
  static readonly MaxUrlLength = 2048;

  id!: string;
  merchantId!: string;
  mode!: Mode;
  url!: string;
  secret!: string;
  /** The secret before the last rotation, still used to sign until `previousSecretExpiresAt`. */
  previousSecret!: string | null;
  previousSecretExpiresAt!: Date | null;
  createdAt!: Date;
  updatedAt!: Date;

  static restore(props: Fields<WebhookEndpoint>): WebhookEndpoint {
    return Object.assign(new WebhookEndpoint(), props);
  }

  static create(merchantId: string, mode: Mode, url: string, secret: string, allowInsecureUrls: boolean, now: Date): WebhookEndpoint {
    const endpoint = WebhookEndpoint.restore({
      id: newId(now),
      merchantId,
      mode,
      url: '',
      secret,
      previousSecret: null,
      previousSecretExpiresAt: null,
      createdAt: now,
      updatedAt: now,
    });
    endpoint.changeUrl(url, allowInsecureUrls, now);
    return endpoint;
  }

  changeUrl(url: string, allowInsecureUrls: boolean, now: Date): void {
    let parsed: URL;
    try {
      if (url.length === 0 || url.length > WebhookEndpoint.MaxUrlLength) throw new Error();
      parsed = new URL(url);
    } catch {
      throw new DomainError('Webhook URL must be an absolute URL.', 'invalid_webhook_url');
    }

    const https = parsed.protocol === 'https:';
    const http = parsed.protocol === 'http:';
    // Plain http is only ever acceptable for test-mode endpoints, and only when the platform
    // allows it (local development). Live events always go over TLS.
    if (!https && !(http && this.mode === 'Test' && allowInsecureUrls))
      throw new DomainError('Webhook URL must use https.', 'invalid_webhook_url');
    if (parsed.username !== '' || parsed.password !== '')
      throw new DomainError('Webhook URL must not contain credentials.', 'invalid_webhook_url');

    this.url = url;
    this.updatedAt = now;
  }

  /** Replaces the secret, keeping the old one valid for `graceMs` so receivers can switch over. */
  rotateSecret(newSecret: string, graceMs: number, now: Date): void {
    if (!Number.isFinite(graceMs) || graceMs < 0 || graceMs > 7 * DAY)
      throw new DomainError('The grace period must be between 0 and 7 days.');

    this.previousSecret = graceMs > 0 ? this.secret : null;
    this.previousSecretExpiresAt = graceMs > 0 ? addMs(now, graceMs) : null;
    this.secret = newSecret;
    this.updatedAt = now;
  }

  /** Secrets to sign with right now: the current one, plus the previous one during its grace period. */
  signingSecrets(now: Date): string[] {
    return this.previousSecret != null && this.previousSecretExpiresAt != null && this.previousSecretExpiresAt > now
      ? [this.secret, this.previousSecret]
      : [this.secret];
  }
}

/**
 * Something that happened to a merchant's resources. The payload is the exact JSON body sent
 * to the merchant, frozen when the event was raised: a retry three hours later describes the
 * payment as it was then, not as it is now.
 */
export interface WebhookEvent {
  id: string;
  merchantId: string;
  mode: Mode;
  type: string;
  payload: string;
  createdAt: Date;
}

/**
 * `Pending`: waiting for its next attempt (or currently being attempted, if leased).
 * `Failed`: every attempt failed; no more will be made unless the event is resent.
 */
export type DeliveryStatus = 'Pending' | 'Succeeded' | 'Failed';

/**
 * One event's journey to one endpoint. Delivery is at-least-once: a receiver must treat the
 * event id as an idempotency key, because a delivery whose response was lost will be retried.
 */
export class WebhookDelivery {
  static readonly MaxErrorLength = 500;

  id!: string;
  eventId!: string;
  merchantId!: string;
  endpointId!: string;
  status!: DeliveryStatus;
  attemptCount!: number;
  nextAttemptAt!: Date;
  /**
   * A worker holding a lease owns this delivery until `leaseExpiresAt`. If it dies mid-attempt
   * the lease runs out and another worker picks the delivery up.
   */
  leaseToken!: string | null;
  leaseExpiresAt!: Date | null;
  lastStatusCode!: number | null;
  lastError!: string | null;
  createdAt!: Date;
  completedAt!: Date | null;

  static restore(props: Fields<WebhookDelivery>): WebhookDelivery {
    return Object.assign(new WebhookDelivery(), props);
  }

  static create(eventId: string, merchantId: string, endpointId: string, now: Date): WebhookDelivery {
    return WebhookDelivery.restore({
      id: newId(now),
      eventId,
      merchantId,
      endpointId,
      status: 'Pending',
      attemptCount: 0,
      nextAttemptAt: now,
      leaseToken: null,
      leaseExpiresAt: null,
      lastStatusCode: null,
      lastError: null,
      createdAt: now,
      completedAt: null,
    });
  }

  isLeasedBy(token: string): boolean {
    return this.leaseToken === token;
  }

  /**
   * Records one attempt. On failure, `retryAfterMs` is the wait before the next one, or null
   * if this was the last attempt allowed.
   */
  recordAttempt(succeeded: boolean, statusCode: number | null, error: string | null, retryAfterMs: number | null, now: Date): void {
    this.attemptCount++;
    this.lastStatusCode = statusCode;
    this.lastError = error == null ? null : truncate(error, WebhookDelivery.MaxErrorLength);
    this.leaseToken = null;
    this.leaseExpiresAt = null;

    if (succeeded) {
      this.status = 'Succeeded';
      this.completedAt = now;
    } else if (retryAfterMs != null) {
      this.nextAttemptAt = addMs(now, retryAfterMs);
    } else {
      this.status = 'Failed';
      this.completedAt = now;
    }
  }

  /** The endpoint was removed: there is nowhere left to deliver to. */
  abandon(reason: string, now: Date): void {
    this.status = 'Failed';
    this.lastError = reason;
    this.leaseToken = null;
    this.leaseExpiresAt = null;
    this.completedAt = now;
  }
}

/** A record of one HTTP request made for a delivery, kept for the merchant's delivery log. */
export interface WebhookAttempt {
  id: string;
  deliveryId: string;
  attemptNumber: number;
  url: string;
  startedAt: Date;
  durationMs: number;
  statusCode: number | null;
  error: string | null;
  responseBody: string | null;
}

export const MaxResponseSnippetLength = 1024;

export function createAttempt(args: Omit<WebhookAttempt, 'id'>): WebhookAttempt {
  return {
    id: newId(args.startedAt),
    ...args,
    error: args.error == null ? null : truncate(args.error, WebhookDelivery.MaxErrorLength),
    responseBody: args.responseBody == null ? null : truncate(args.responseBody, MaxResponseSnippetLength),
  };
}
