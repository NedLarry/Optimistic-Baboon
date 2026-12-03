import type { Logger, RecurringJob } from './application/ports.js';

/**
 * Runs each job on its own interval, one pass at a time (a pass never overlaps the previous
 * one). A failed pass is logged and retried on the next tick; it never takes the process down.
 * Jobs are safe to run on several instances at once — each claims its work with row locks
 * (SKIP LOCKED) rather than assuming it is the only worker.
 */
export class WorkerHost {
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly running = new Set<Promise<unknown>>();
  private stopped = false;

  constructor(
    private readonly jobs: RecurringJob[],
    private readonly intervalSeconds: Record<string, number>,
    private readonly logger: Logger,
  ) {}

  start(): void {
    for (const job of this.jobs) this.schedule(job);
  }

  private schedule(job: RecurringJob): void {
    if (this.stopped) return;
    const seconds = Math.max(1, this.intervalSeconds[job.name] ?? 5);
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      const pass = this.runPass(job).finally(() => {
        this.running.delete(pass);
        this.schedule(job);
      });
      this.running.add(pass);
    }, seconds * 1000);
    this.timers.add(timer);
  }

  private async runPass(job: RecurringJob): Promise<void> {
    try {
      const processed = await job.runOnce();
      if (processed > 0) this.logger.info({ job: job.name, processed }, 'Job pass processed items');
    } catch (error) {
      this.logger.error({ err: error, job: job.name }, 'Job pass failed; retrying on the next tick');
    }
  }

  /** Stops scheduling and waits for passes already running to finish. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled([...this.running]);
  }
}
