import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job, Worker } from 'bullmq';
import {
  DISPATCH_JOBS,
  DISPATCH_QUEUE_NAME,
  DispatchOrderJobData,
  OfferTimeoutJobData,
} from '../infrastructure/queue/queue.constants';
import { QueueService } from '../infrastructure/queue/queue.service';
import { DispatchService } from '../modules/dispatch/dispatch.service';

@Injectable()
export class DispatchWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DispatchWorker.name);
  private worker: Worker | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly queueService: QueueService,
    private readonly dispatchService: DispatchService,
  ) {}

  async onModuleInit(): Promise<void> {
    const redisUrl =
      this.configService.get<string>('redisUrl') || 'redis://localhost:6379';
    const parsed = new URL(redisUrl);

    this.worker = new Worker(
      DISPATCH_QUEUE_NAME,
      async (job: Job) => this.processJob(job),
      {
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
        concurrency: 10,
      },
    );

    this.worker.on('completed', (job) => {
      this.logger.debug(`Completed job ${job.name} (${job.id})`);
    });

    this.worker.on('failed', (job, err) => {
      this.logger.error(
        `Failed job ${job?.name} (${job?.id}): ${err.message}`,
        err.stack,
      );
    });

    await this.queueService.ensureOfflineSweepJob();
    this.logger.log(
      `Dispatch worker listening on queue "${DISPATCH_QUEUE_NAME}" (concurrency=10)`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (this.worker) {
      await this.worker.close().catch(() => undefined);
      this.worker = null;
      this.logger.log('Dispatch worker stopped gracefully');
    }
  }

  private async processJob(job: Job): Promise<unknown> {
    switch (job.name) {
      case DISPATCH_JOBS.DISPATCH_ORDER: {
        const data = job.data as DispatchOrderJobData;
        return this.dispatchService.dispatchOrder(data.orderId, data.attempt ?? 0);
      }
      case DISPATCH_JOBS.OFFER_TIMEOUT: {
        const data = job.data as OfferTimeoutJobData;
        return this.dispatchService.expireOffer(data.offerId, data.orderId, true);
      }
      case DISPATCH_JOBS.OFFLINE_SWEEP: {
        return this.dispatchService.sweepOfflineRiders();
      }
      default:
        this.logger.warn(`Unknown job name received: ${job.name}`);
        return null;
    }
  }
}
