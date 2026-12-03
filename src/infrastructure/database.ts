import { AsyncLocalStorage } from 'node:async_hooks';
import { PrismaPg } from '@prisma/adapter-pg';
import { UniqueConstraintError, type UnitOfWork } from '../application/ports.js';
import { Prisma, PrismaClient } from '../generated/prisma/client.js';

export type Client = Prisma.TransactionClient;

export function createPrismaClient(connectionString: string, poolSize = 20): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString, max: poolSize }) });
}

/**
 * The connection to PostgreSQL and the unit of work. While `inTransaction` runs, the active
 * transaction is carried in AsyncLocalStorage, so every repository call made inside it joins
 * that transaction without the transaction being passed around — and a nested
 * `inTransaction` simply runs inside the outer one.
 */
export class Database implements UnitOfWork {
  private readonly current = new AsyncLocalStorage<Client>();

  constructor(
    readonly prisma: PrismaClient,
    private readonly transactionTimeoutMs = 30_000,
  ) {}

  /** The active transaction, or the pool outside one. */
  get client(): Client {
    return this.current.getStore() ?? this.prisma;
  }

  get inTransactionNow(): boolean {
    return this.current.getStore() !== undefined;
  }

  async inTransaction<T>(operation: () => Promise<T>): Promise<T> {
    if (this.current.getStore()) return operation();
    try {
      return await this.prisma.$transaction((tx) => this.current.run(tx, operation), {
        maxWait: 10_000,
        timeout: this.transactionTimeoutMs,
      });
    } catch (error) {
      throw translate(error);
    }
  }

  /** Runs one statement, translating unique violations into `UniqueConstraintError`. */
  async run<T>(statement: (client: Client) => Promise<T>): Promise<T> {
    try {
      return await statement(this.client);
    } catch (error) {
      throw translate(error);
    }
  }

  async canConnect(): Promise<boolean> {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return true;
    } catch {
      return false;
    }
  }
}

function translate(error: unknown): unknown {
  if (error instanceof UniqueConstraintError) return error;
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    const meta = error.meta as { target?: unknown; driverAdapterError?: { cause?: { constraint?: { index?: string } } } } | undefined;
    const target = meta?.driverAdapterError?.cause?.constraint?.index ?? (typeof meta?.target === 'string' ? meta.target : null);
    return new UniqueConstraintError(target, { cause: error });
  }
  return error;
}

/** bigint columns hold minor units; they are always far inside JavaScript's safe integer range. */
export function toNumber(value: bigint): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new RangeError(`Amount ${value} is outside the safe integer range.`);
  return n;
}

export const toNumberOrNull = (value: bigint | null): number | null => (value === null ? null : toNumber(value));

export const toJson = (value: Record<string, string> | null) => value ?? Prisma.DbNull;

export const fromJson = (value: unknown): Record<string, string> | null => (value == null ? null : (value as Record<string, string>));
