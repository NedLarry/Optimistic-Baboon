import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import express, { type NextFunction, type Request, type Response } from 'express';
import { Logger as NestPinoLogger } from 'nestjs-pino';
import type { Logger as PinoLogger } from 'pino';
import type { Container } from '../container.js';
import { newId } from '../domain/common.js';
import { AppModule } from './app.module.js';
import { auditMiddleware } from './common/audit.js';
import { writeProblem } from './common/problem.js';
import type { ApiRequest } from './common/request.js';

const validCorrelationId = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Builds the Nest application around a container. The request pipeline:
 *
 * 1. correlation id — the caller's `X-Correlation-Id` if well-formed, else a new one; echoed
 *    on the response and attached to logs, errors and audit entries;
 * 2. audit — every POST/PUT/PATCH/DELETE is recorded as its response is sent;
 * 3. JSON body — malformed JSON is a 400 problem, not Express's HTML error page;
 * 4. `AccessGuard` — identify, rate limit, authorize;
 * 5. `AuditCaptureInterceptor` — the redacted request, for the audit entry;
 * 6. Zod pipes, the controller, and `ProblemDetailsFilter` for anything thrown.
 */
export async function createApp(container: Container, logger: PinoLogger): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(container, logger), {
    bodyParser: false,
    bufferLogs: true,
    // Throw instead of exiting the process, so a bad start is reported (and tests can see it).
    abortOnError: false,
  });
  app.useLogger(app.get(NestPinoLogger));

  app.disable('x-powered-by');
  // Behind a proxy, set TRUST_PROXY to its address so rate limits and audit see the real
  // client IP. X-Forwarded-For is deliberately not trusted as-is.
  app.set('trust proxy', container.config.trustProxy);

  app.use((req: ApiRequest, res: Response, next: NextFunction) => {
    const supplied = req.get('x-correlation-id');
    // Anything else (too long, odd characters) could be used to inject into logs.
    req.correlationId = supplied && validCorrelationId.test(supplied) ? supplied : newId(new Date()).replaceAll('-', '');
    res.setHeader('X-Correlation-Id', req.correlationId);
    next();
  });
  app.use(auditMiddleware(container));
  app.use(express.json({ limit: '1mb' }));
  app.use((error: Error & { type?: string; status?: number }, req: Request, res: Response, next: NextFunction) => {
    const id = (req as ApiRequest).correlationId;
    if (error.type === 'entity.parse.failed')
      return writeProblem(res, id, { status: 400, title: 'Invalid request', detail: 'The request body is not valid JSON.', code: 'invalid_request', extra: {}, headers: {} });
    if (error.type === 'entity.too.large')
      return writeProblem(res, id, { status: 413, title: 'Payload too large', detail: 'The request body is too large.', code: 'payload_too_large', extra: {}, headers: {} });
    if (error.status !== undefined && error.status >= 400 && error.status < 500)
      return writeProblem(res, id, { status: error.status, title: 'Invalid request', detail: error.message, code: 'invalid_request', extra: {}, headers: {} });
    next(error);
  });

  await app.init();
  return app;
}
