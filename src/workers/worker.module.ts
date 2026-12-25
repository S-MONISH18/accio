import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import configuration from '../config/configuration';
import { DatabaseModule } from '../infrastructure/database/database.module';
import { QueueModule } from '../infrastructure/queue/queue.module';
import { RedisModule } from '../infrastructure/redis/redis.module';
import { DispatchModule } from '../modules/dispatch/dispatch.module';
import { DispatchWorker } from './dispatch.worker';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
    }),
    DatabaseModule,
    RedisModule,
    QueueModule,
    DispatchModule,
  ],
  providers: [DispatchWorker],
})
export class WorkerModule {}
