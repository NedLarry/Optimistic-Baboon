import { existsSync } from 'node:fs';
import { pino } from 'pino';
import { createApp } from './api/create-app.js';
import { loadConfig } from './config.js';
import { createContainer } from './container.js';

// Local development reads .env; elsewhere configuration comes from the environment.
if (existsSync('.env')) process.loadEnvFile('.env');

const config = loadConfig();

// Structured JSON logs everywhere. Each request's lines carry its correlation id.
const logger = pino({
  level: config.logLevel,
  // Credentials and card data never reach the logs, even if a future log line includes a request.
  redact: ['req.headers.authorization', 'req.headers.cookie', '*.cvv', '*.number'],
});

if (config.adminApiKey === null) logger.warn('ADMIN_API_KEY is not set (or under 32 characters): the admin API is disabled.');

const container = createContainer(config, { logger });
const app = await createApp(container, logger);

// On SIGINT/SIGTERM: stop taking requests, let running job passes finish, close the pool.
app.enableShutdownHooks(['SIGINT', 'SIGTERM']);
await app.listen(config.port, config.host);
logger.info({ port: config.port }, 'Listening');
