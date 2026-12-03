import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Inject } from '@nestjs/common';
import type { Response } from 'express';
import type { Logger } from '../../application/ports.js';
import { ConflictError, DomainError, NotFoundError } from '../../domain/common.js';
import { ProblemError, writeProblem } from './problem.js';
import type { ApiRequest } from './request.js';
import { APP_LOGGER } from './tokens.js';
import { ValidationError } from './validation.js';

/**
 * Turns every error into RFC 7807 problem details with a stable `code` and the request's
 * correlation id: `NotFoundError` → 404, `ConflictError` → 409, any other `DomainError` → 400,
 * validation failures → 400 with field errors, Nest's own HTTP errors (unknown route…) by their
 * status, and anything else → 500 without internals.
 */
@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  constructor(@Inject(APP_LOGGER) private readonly logger: Logger) {}

  catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<ApiRequest>();
    const response = http.getResponse<Response>();
    writeProblem(response, request.correlationId, this.toProblem(error, request));
  }

  private toProblem(error: unknown, request: ApiRequest): ProblemError {
    if (error instanceof ProblemError) return error;
    if (error instanceof ValidationError)
      return new ProblemError(400, 'One or more validation errors occurred.', undefined, 'validation_failed', { errors: error.errors });
    if (error instanceof NotFoundError) return new ProblemError(404, 'Not found', error.message, error.code);
    if (error instanceof ConflictError) return new ProblemError(409, 'Conflict', error.message, error.code);
    if (error instanceof DomainError) return new ProblemError(400, 'Invalid request', error.message, error.code);

    if (error instanceof HttpException && error.getStatus() < 500) {
      const status = error.getStatus();
      // Nest's "Cannot GET /x" says nothing a client can use, and echoes the path.
      const detail = status === 404 ? undefined : error.message;
      return new ProblemError(status, titles[status] ?? 'Invalid request', detail, codes[status] ?? 'invalid_request');
    }

    this.logger.error({ err: error, correlationId: request.correlationId }, 'Unhandled error');
    return new ProblemError(500, 'An unexpected error occurred.', undefined, 'internal_error');
  }
}

const titles: Record<number, string> = { 400: 'Invalid request', 404: 'Not found', 405: 'Method not allowed', 413: 'Payload too large', 415: 'Unsupported media type' };
const codes: Record<number, string> = { 404: 'not_found', 413: 'payload_too_large', 415: 'unsupported_media_type' };
