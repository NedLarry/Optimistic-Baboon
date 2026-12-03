import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { fixedTimeEquals } from '../../application/crypto.js';
import { MerchantService } from '../../application/merchants.js';
import type { AppConfig } from '../../config.js';
import { AUTH, type AuthScheme, RATE_LIMIT, type RateLimitPolicy } from './decorators.js';
import { ProblemError } from './problem.js';
import { FixedWindowLimiter } from './rate-limit.js';
import type { ApiRequest } from './request.js';
import { APP_CONFIG } from './tokens.js';

/**
 * The global guard, in three steps:
 *
 * 1. identify — resolve the bearer key for the route's scheme, without refusing yet;
 * 2. rate limit — per API key when there is one, else per connecting address; checkout calls
 *    per session. Identifying first means limits follow the key, and limiting before refusing
 *    means a run of bad keys is throttled too;
 * 3. authorize — 401 without a valid key for the scheme, 403 for a publishable key.
 */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(MerchantService) private readonly merchants: MerchantService,
    @Inject(FixedWindowLimiter) private readonly limiter: FixedWindowLimiter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    // The route's own rule wins over its controller's; `@Public()` declares 'none'.
    const declared = this.reflector.getAllAndOverride<AuthScheme | 'none' | undefined>(AUTH, targets);
    const scheme = declared === 'none' ? undefined : declared;
    const policy = this.reflector.getAllAndOverride<RateLimitPolicy | false | undefined>(RATE_LIMIT, targets);
    const request = context.switchToHttp().getRequest<ApiRequest>();

    await this.identify(request, scheme);
    if (policy !== false) this.limit(request, policy);

    if (scheme && !request.identity)
      throw new ProblemError(401, 'Unauthorized', request.authFailure ?? undefined, 'unauthorized', {}, { 'WWW-Authenticate': 'Bearer' });
    if (scheme === 'secret' && request.identity?.kind === 'merchant' && request.identity.keyKind !== 'Secret')
      throw new ProblemError(403, 'Forbidden', 'This endpoint needs a secret key (sk_…); publishable keys cannot call it.', 'forbidden');
    return true;
  }

  private async identify(request: ApiRequest, scheme: AuthScheme | undefined): Promise<void> {
    const token = bearerToken(request);
    if (scheme === 'secret') {
      if (token === null) {
        request.authFailure = "Provide your secret key as 'Authorization: Bearer sk_…'.";
        return;
      }
      const result = await this.merchants.authenticate(token);
      if (result.key) {
        const { keyId, merchantId, mode, kind } = result.key;
        request.identity = { kind: 'merchant', keyId, merchantId, mode, keyKind: kind };
      } else
        request.authFailure =
          result.failure === 'LiveModeNotEnabled'
            ? 'Live mode has not been enabled for this merchant. Use your test keys until it is activated.'
            : 'Invalid API key.';
    } else if (scheme === 'admin') {
      // No key configured = admin API disabled. There is no default.
      const admin = this.config.adminApiKey;
      if (token !== null && admin !== null && fixedTimeEquals(token, admin)) request.identity = { kind: 'admin' };
      else request.authFailure = "Provide the admin key as 'Authorization: Bearer …'.";
    }
  }

  private limit(request: ApiRequest, policy: RateLimitPolicy | undefined): void {
    const limits = this.config.rateLimits;
    const caller = request.identity?.kind === 'merchant' ? `key:${request.identity.keyId}` : `ip:${request.ip}`;
    const checks = [{ key: `global:${caller}`, window: limits.global }];
    if (policy === 'financial') checks.push({ key: `financial:${caller}`, window: limits.financial });
    // Per checkout session, not per IP: many real customers share one IP behind mobile
    // carriers' NAT, but each has their own token.
    if (policy === 'checkout') checks.push({ key: `checkout:${request.params.token}`, window: limits.checkout });

    for (const { key, window } of checks) {
      const decision = this.limiter.take(key, window);
      if (!decision.allowed)
        throw new ProblemError(
          429,
          'Too many requests',
          `Too many requests. Retry after ${decision.retryAfterSeconds} seconds.`,
          'rate_limited',
          {},
          { 'Retry-After': String(decision.retryAfterSeconds) },
        );
    }
  }
}

function bearerToken(request: ApiRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !/^bearer /i.test(header)) return null;
  const token = header.slice(7).trim();
  return token === '' ? null : token;
}
