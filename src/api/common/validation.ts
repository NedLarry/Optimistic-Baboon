import { Injectable, type PipeTransform } from '@nestjs/common';
import { z } from 'zod';
import { notFound } from './problem.js';

/** The request failed validation. Maps to 400 with field-level errors. */
export class ValidationError extends Error {
  constructor(readonly errors: Record<string, string[]>) {
    super('One or more validation errors occurred.');
    this.name = 'ValidationError';
  }
}

export function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;

  const errors: Record<string, string[]> = {};
  for (const issue of result.error.issues) (errors[issue.path.map(String).join('.') || 'body'] ??= []).push(issue.message);
  throw new ValidationError(errors);
}

/** Validates a body or query object against a Zod schema: `@Body(new ZodPipe(schema))`. */
export class ZodPipe<T extends z.ZodType> implements PipeTransform<unknown, z.infer<T>> {
  constructor(private readonly schema: T) {}
  transform(value: unknown): z.infer<T> {
    return parse(this.schema, value);
  }
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && uuidPattern.test(value);

/** Checkout tokens are 43 base64url characters; anything else cannot be one. */
export const isCheckoutToken = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

/** A resource id that isn't a UUID names nothing: 404, like a route that doesn't match. */
@Injectable()
export class IdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!isUuid(value)) throw notFound();
    return value;
  }
}

@Injectable()
export class CheckoutTokenPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!isCheckoutToken(value)) throw notFound();
    return value;
  }
}

// ---------------------------------------------------------------------------------------
// Schema building blocks
//
// The `.meta()` calls change nothing about validation. They describe in JSON Schema terms what
// a custom `refine` checks, which the OpenAPI document (api/openapi) could not see otherwise.
// ---------------------------------------------------------------------------------------

export const MaxAmount = 100_000_000_000;

/** A required string: not missing, not empty, not only whitespace. */
export const requiredString = (max: number, message = 'This field is required.') =>
  z
    .string({ error: message })
    .refine((s) => s.trim().length > 0, message)
    .refine((s) => s.length <= max, `Must be at most ${max} characters.`)
    .meta({ minLength: 1, maxLength: max });

export const optionalString = (max: number) => z.string().max(max, `Must be at most ${max} characters.`).nullish();

export const amount = z
  .number({ error: 'Must be a whole number of minor units.' })
  .int('Must be a whole number of minor units.')
  .min(1, `Must be between 1 and ${MaxAmount}.`)
  .max(MaxAmount, `Must be between 1 and ${MaxAmount}.`)
  .meta({ description: "In the currency's minor unit (kobo, cents): 150000 is NGN 1,500.00." });

/** Lenient on purpose: exactly one '@', not first or last. */
export const email = (max: number) =>
  requiredString(max).refine((s) => {
    const at = s.indexOf('@');
    return at > 0 && at === s.lastIndexOf('@') && at < s.length - 1;
  }, 'Must be a valid email address.')
    .meta({ format: 'email', maxLength: max });

export const accountNumber = z.string().regex(/^[0-9]{10}$/, 'Account number must be 10 digits.').meta({ example: '0123456789' });

export const metadata = z
  .record(z.string(), z.string({ error: 'Metadata values must be strings.' }))
  .nullish()
  .meta({ description: 'Up to 20 string key/value pairs, stored and echoed back.', maxProperties: 20 });

const integer = z.coerce.number({ error: 'Must be an integer.' }).int('Must be an integer.');
export const pageQuery = {
  skip: integer.default(0).meta({ minimum: 0, description: 'Items to skip.' }),
  take: integer.default(25).meta({ minimum: 1, maximum: 100, description: 'Page size, 1–100.' }),
};
export const integerQuery = (fallback: number) => integer.default(fallback);

/** An enum query value matched case-insensitively. */
export const enumQuery = <T extends string>(values: readonly T[]) =>
  z
    .string()
    .transform((v, ctx) => {
      const match = values.find((x) => x.toLowerCase() === v.toLowerCase());
      if (!match) {
        ctx.addIssue({ code: 'custom', message: `Must be one of: ${values.join(', ')}.` });
        return z.NEVER;
      }
      return match;
    })
    .optional()
    .meta({ enum: [...values], description: 'Case-insensitive.' });

export const uuidQuery = z.string().regex(uuidPattern, 'Must be a UUID.').optional().meta({ format: 'uuid' });

export const dateQuery = z
  .string()
  .refine((s) => !Number.isNaN(Date.parse(s)), 'Must be an ISO 8601 date-time.')
  .transform((s) => new Date(s))
  .optional()
  .meta({ format: 'date-time' });
