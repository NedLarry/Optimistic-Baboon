import type { Request } from 'express';
import type { MerchantContext } from '../../application/ports.js';
import type { Mode } from '../../domain/common.js';
import type { ApiKeyKind } from '../../domain/merchants.js';

export type Identity =
  | { kind: 'merchant'; merchantId: string; mode: Mode; keyId: string; keyKind: ApiKeyKind }
  | { kind: 'admin' };

/** What the pipeline attaches to each request as it goes. */
export interface RequestState {
  correlationId: string;
  identity?: Identity | null;
  authFailure?: string | null;
  auditBody?: string | null;
}

export type ApiRequest = Request & RequestState;

/** The authenticated merchant. Only valid on routes with `@Auth('secret')`. */
export function merchantContext(request: ApiRequest): MerchantContext {
  const id = request.identity;
  if (id?.kind !== 'merchant') throw new Error("No authenticated merchant on this request. Is the route missing @Auth('secret')?");
  return { merchantId: id.merchantId, mode: id.mode, apiKeyId: id.keyId };
}
