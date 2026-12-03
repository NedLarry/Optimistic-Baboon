import { Controller, Get, Inject, Module, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Database } from '../../infrastructure/database.js';
import { NoRateLimit } from '../common/decorators.js';

@Controller('api/health')
@NoRateLimit()
export class HealthController {
  constructor(@Inject(Database) private readonly db: Database) {}

  /** Liveness: the process is up. */
  @Get()
  live() {
    return { status: 'Healthy', timestamp: new Date() };
  }

  /** Readiness: the database is reachable, so requests can actually be served. */
  @Get('ready')
  async ready(@Res({ passthrough: true }) res: Response) {
    const ready = await this.db.canConnect();
    res.status(ready ? 200 : 503);
    return { status: ready ? 'Ready' : 'Unavailable', timestamp: new Date() };
  }
}

@Module({ controllers: [HealthController] })
export class HealthModule {}
