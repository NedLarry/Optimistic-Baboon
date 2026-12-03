import type { Response } from 'express';
import type { IdempotentResult } from '../../application/dtos.js';
import { ProblemError } from './problem.js';

/**
 * Answers an idempotent create: the resource (fresh, or replayed with `Idempotent-Replayed:
 * true`) with `status` and a Location header, or a 422/409 problem.
 */
export function idempotentResponse<T extends { id: string }>(
  res: Response,
  result: IdempotentResult<T>,
  options: { status: number; location: (v: T) => string; key: string; resource: string; reference?: string },
): T {
  switch (result.outcome) {
    case 'Created':
    case 'Replayed':
      if (result.outcome === 'Replayed') res.setHeader('Idempotent-Replayed', 'true');
      res.status(options.status).setHeader('Location', options.location(result.value));
      return result.value;
    case 'IdempotencyKeyReused':
      throw new ProblemError(
        422,
        'Idempotency key already used',
        `The Idempotency-Key '${options.key}' was already used with a different request body. ` +
          `Use a new key for a new ${options.resource}, or resend the original body to retrieve the original ${options.resource}.`,
        'idempotency_key_reused',
      );
    case 'ReferenceAlreadyUsed':
      throw new ProblemError(
        409,
        'Reference already used',
        `A ${options.resource} with reference '${options.reference}' already exists. References must be unique.`,
        'reference_already_used',
      );
  }
}
