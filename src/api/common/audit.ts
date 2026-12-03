import { type CallHandler, type ExecutionContext, Inject, Injectable, type NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { NextFunction, Response } from 'express';
import type { Observable } from 'rxjs';
import { redactToJson } from '../../application/audit-redactor.js';
import type { Container } from '../../container.js';
import { createAuditLog } from '../../domain/audit.js';
import { AUDIT_BODY_AS } from './decorators.js';
import type { ApiRequest } from './request.js';

const auditedMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Captures what was asked, already redacted, once the caller has been let in (interceptors run
 * after guards, so a refused request is audited without its body).
 */
@Injectable()
export class AuditCaptureInterceptor implements NestInterceptor {
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<ApiRequest>();
    if (auditedMethods.has(request.method)) {
      const bodyAs = this.reflector.getAllAndOverride<string | undefined>(AUDIT_BODY_AS, [context.getHandler(), context.getClass()]);
      const args: Record<string, unknown> = { ...request.params, ...(request.query as object) };
      if (request.body !== undefined) args[bodyAs ?? 'request'] = request.body;
      request.auditBody = redactToJson(args);
    }
    return next.handle();
  }
}

/**
 * Writes an audit entry for every POST/PUT/PATCH/DELETE, including rejected ones (a run of
 * 401s is exactly what an audit trail is for). It wraps the response's `end`, so the entry is
 * written — with the status the caller actually gets — before the response leaves: a caller
 * that got an answer can rely on it having been audited.
 */
export function auditMiddleware(container: Container) {
  return (request: ApiRequest, response: Response, next: NextFunction) => {
    if (!auditedMethods.has(request.method)) return next();

    const started = performance.now();
    const end = response.end.bind(response) as (...args: unknown[]) => Response;
    let ended = false;

    response.end = ((...args: unknown[]) => {
      if (ended) return response;
      ended = true;
      void write(container, request, response, Math.round(performance.now() - started)).finally(() => end(...args));
      return response;
    }) as Response['end'];

    next();
  };
}

async function write(container: Container, request: ApiRequest, response: Response, durationMs: number): Promise<void> {
  try {
    const id = request.identity;
    // The route template, never the raw path: checkout paths carry a token.
    const route = (request.route as { path?: unknown } | undefined)?.path;
    await container.repos.auditLogs.add(
      createAuditLog({
        merchantId: id?.kind === 'merchant' ? id.merchantId : null,
        mode: id?.kind === 'merchant' ? id.mode : null,
        actorType: id?.kind === 'merchant' ? 'api_key' : id?.kind === 'admin' ? 'admin' : 'anonymous',
        actorId: id?.kind === 'merchant' ? id.keyId : null,
        method: request.method,
        route: typeof route === 'string' ? route.replace(/^\//, '') : '(unmatched)',
        statusCode: response.statusCode,
        requestBody: request.auditBody ?? null,
        idempotencyKey: request.get('idempotency-key') ?? null,
        ipAddress: request.ip ?? null,
        correlationId: request.correlationId,
        durationMs,
        createdAt: container.clock.now(),
      }),
    );
  } catch (error) {
    // Never fail a request that has already been answered because its audit write failed.
    (request as { log?: { error(o: object, m: string): void } }).log?.error({ err: error }, 'Could not write the audit entry');
  }
}
