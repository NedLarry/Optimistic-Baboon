import type { Response } from 'express';

/**
 * An RFC 7807 problem the API answers with: a status, a stable machine-readable `code`, and
 * optionally field errors and response headers (WWW-Authenticate, Retry-After). Thrown from
 * guards, pipes and controllers; written by `ProblemDetailsFilter`.
 */
export class ProblemError extends Error {
  constructor(
    readonly status: number,
    readonly title: string,
    readonly detail: string | undefined,
    readonly code: string,
    readonly extra: Record<string, unknown> = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(detail ?? title);
    this.name = 'ProblemError';
  }
}

export const notFound = (detail?: string) => new ProblemError(404, 'Not found', detail, 'not_found');

export function writeProblem(
  res: Response,
  correlationId: string | undefined,
  problem: Pick<ProblemError, 'status' | 'title' | 'detail' | 'code' | 'extra' | 'headers'>,
): void {
  for (const [name, value] of Object.entries(problem.headers)) res.setHeader(name, value);
  res
    .status(problem.status)
    .type('application/problem+json')
    .send(
      JSON.stringify({
        title: problem.title,
        status: problem.status,
        ...(problem.detail !== undefined && { detail: problem.detail }),
        code: problem.code,
        ...problem.extra,
        correlationId,
      }),
    );
}

/** The value, or a 404 problem if there is none. */
export function found<T>(value: T | null | undefined): T {
  if (value == null) throw notFound();
  return value;
}
