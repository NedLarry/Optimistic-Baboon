import { SetMetadata, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { MerchantContext } from '../../application/ports.js';
import { type ApiRequest, merchantContext } from './request.js';
import { ValidationError } from './validation.js';

export const AUTH = 'instantly:auth';
export const RATE_LIMIT = 'instantly:rate-limit';
export const AUDIT_BODY_AS = 'instantly:audit-body-as';

export type AuthScheme = 'secret' | 'admin';
export type RateLimitPolicy = 'financial' | 'checkout';

/** `secret`: a merchant's sk_ key (pk_ keys get 403). `admin`: the operator key. Without it: anonymous. */
export const Auth = (scheme: AuthScheme) => SetMetadata(AUTH, scheme);

/**
 * Anyone may call this route, without a key, even inside a controller marked `@Auth(...)`. Only
 * for what is safe to publish: it is still rate limited, per connecting address.
 */
export const Public = () => SetMetadata(AUTH, 'none');

/** An extra limit on top of the global one. */
export const RateLimit = (policy: RateLimitPolicy) => SetMetadata(RATE_LIMIT, policy);

/** Exempts a route from rate limiting (health probes). */
export const NoRateLimit = () => SetMetadata(RATE_LIMIT, false);

/** The name the request body is audited under. Redaction is by name, so `card` hides it whole. */
export const AuditBodyAs = (name: string) => SetMetadata(AUDIT_BODY_AS, name);

/** The merchant and mode the request was authenticated as. */
export const CurrentMerchant = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): MerchantContext => merchantContext(ctx.switchToHttp().getRequest<ApiRequest>()),
);

/** The Idempotency-Key header, required on every call that moves money. */
export const IdempotencyKey = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const raw = ctx.switchToHttp().getRequest<ApiRequest>().headers['idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value.trim() === '' || value.length > 255)
    throw new ValidationError({ 'Idempotency-Key': ['The Idempotency-Key header is required (1–255 characters).'] });
  return value;
});
