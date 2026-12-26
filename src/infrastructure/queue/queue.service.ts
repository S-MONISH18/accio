import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import {
  DISPATCH_JOBS,
  DISPATCH_QUEUE_NAME,
  DispatchOrderJobData,
  OfferTimeoutJobData,
} from './queue.constants';

@Injectable()
export class QueueService implements OnModuleDestroy {
  private readonly logger = new Logger(QueueService.name);
  public readonly dispatchQueue: Queue;

  constructor(private readonly configService: ConfigService) {
    const redisUrl =
      this.configService.get<string>('redisUrl') || 'redis://localhost:6379';
    const parsed = new URL(redisUrl);

    this.dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
      connection: {
        host: parsed.hostname,
        port: parsed.port ? parseInt(parsed.port, 10) : 6379,
        password: parsed.password || undefined,
        username: parsed.username || undefined,
        db:
          parsed.pathname && parsed.pathname.length > 1
            ? parseInt(parsed.pathname.slice(1), 10)
            : 0,
        ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
        maxRetriesPerRequest: null,
      },
      defaultJobOptions: {
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 2000 },
      },
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.dispatchQueue.close().catch(() => undefined);
  }

  async enqueueDispatchOrder(
    orderId: string,
    attempt = 0,
    delayMs = 0,
  ): Promise<void> {
    const data: DispatchOrderJobData = { orderId, attempt };
    // Deterministic jobId per attempt prevents duplicate concurrent jobs for the same wave.
    const jobId = `dispatch_${orderId}_${attempt}_${Math.floor(Date.now() / 500)}`;
    await this.dispatchQueue.add(DISPATCH_JOBS.DISPATCH_ORDER, data, {
      jobId,
      delay: delayMs,
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 1000,
      },
    });
    this.logger.debug(
      `Enqueued ${DISPATCH_JOBS.DISPATCH_ORDER} for order=${orderId} attempt=${attempt} delay=${delayMs}ms`,
    );
  }

  async enqueueOfferTimeout(
    offerId: string,
    orderId: string,
    delayMs: number,
  ): Promise<void> {
    const data: OfferTimeoutJobData = { offerId, orderId };
    await this.dispatchQueue.add(DISPATCH_JOBS.OFFER_TIMEOUT, data, {
      jobId: `timeout_${offerId}`,
      delay: Math.max(0, delayMs),
      attempts: 3,
      backoff: {
        type: 'fixed',
        delay: 1000,
      },
    });
    this.logger.debug(
      `Enqueued ${DISPATCH_JOBS.OFFER_TIMEOUT} for offer=${offerId} delay=${delayMs}ms`,
    );
  }

  async ensureOfflineSweepJob(): Promise<void> {
    await this.dispatchQueue.add(
      DISPATCH_JOBS.OFFLINE_SWEEP,
      {},
      {
        jobId: 'offline_sweep_repeatable',
        repeat: { every: 15_000 },
      },
    );
  }

  async getQueueStats() {
    const [waiting, active, delayed, completed, failed] = await Promise.all([
      this.dispatchQueue.getWaitingCount(),
      this.dispatchQueue.getActiveCount(),
      this.dispatchQueue.getDelayedCount(),
      this.dispatchQueue.getCompletedCount(),
      this.dispatchQueue.getFailedCount(),
    ]);
    return { waiting, active, delayed, completed, failed };
  }
}
