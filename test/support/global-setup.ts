import { execFileSync } from 'node:child_process';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
    redisUrl: string;
  }
}

/**
 * Starts a throwaway PostgreSQL and Redis (Testcontainers, like the .NET suite) and applies the
 * migrations once. Set TEST_DATABASE_URL / TEST_REDIS_URL to use existing ones instead (an
 * empty database; a Redis whose `instantly:banks` key the tests may overwrite).
 */
export default async function setup(project: TestProject) {
  const [postgres, redis] = await Promise.all([startPostgres(), startRedis()]);

  execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: { ...process.env, DATABASE_URL: postgres.url }, stdio: 'pipe' });
  project.provide('databaseUrl', postgres.url);
  project.provide('redisUrl', redis.url);

  return async () => {
    await Promise.all([postgres.stop?.(), redis.stop?.()]);
  };
}

type Started = { url: string; stop?: () => Promise<unknown> };

async function startPostgres(): Promise<Started> {
  if (process.env.TEST_DATABASE_URL) return { url: process.env.TEST_DATABASE_URL };
  const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
  const container = await new PostgreSqlContainer('postgres:17-alpine').start();
  return { url: container.getConnectionUri(), stop: () => container.stop() };
}

async function startRedis(): Promise<Started> {
  if (process.env.TEST_REDIS_URL) return { url: process.env.TEST_REDIS_URL };
  const { RedisContainer } = await import('@testcontainers/redis');
  const container = await new RedisContainer('redis:7.4-alpine').start();
  return { url: container.getConnectionUrl(), stop: () => container.stop() };
}
