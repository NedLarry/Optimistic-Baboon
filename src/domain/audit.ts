import { type Mode, newId, truncate } from './common.js';

/**
 * Who did what, and with what result. Written for every state-changing request. The request
 * body is stored only after sensitive fields have been removed.
 */
export interface AuditLog {
  id: string;
  /** The merchant whose key made the request; null for admin and anonymous (checkout) requests. */
  merchantId: string | null;
  mode: Mode | null;
  actorType: 'api_key' | 'admin' | 'anonymous';
  /** The API key's id for merchant requests. Never the key itself. */
  actorId: string | null;
  method: string;
  /** The route template (`api/refunds/:id`), never the raw path: some paths carry credentials. */
  route: string;
  statusCode: number;
  requestBody: string | null;
  idempotencyKey: string | null;
  ipAddress: string | null;
  correlationId: string;
  durationMs: number;
  createdAt: Date;
}

export const MaxAuditBodyLength = 8_000;

export function createAuditLog(args: Omit<AuditLog, 'id'>): AuditLog {
  return {
    id: newId(args.createdAt),
    ...args,
    route: truncate(args.route, 200),
    requestBody: args.requestBody == null ? null : truncate(args.requestBody, MaxAuditBodyLength),
    idempotencyKey: args.idempotencyKey == null ? null : truncate(args.idempotencyKey, 255),
    ipAddress: args.ipAddress == null ? null : truncate(args.ipAddress, 64),
    correlationId: truncate(args.correlationId, 64),
  };
}
