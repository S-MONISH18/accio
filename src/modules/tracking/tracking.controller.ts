import {
  Controller,
  Get,
  Logger,
  Param,
  ParseUUIDPipe,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { OrderStatus, UserRole } from '@prisma/client';
import { Response } from 'express';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { TrackingEventMessage, TrackingService } from './tracking.service';

@ApiTags('Tracking')
@ApiBearerAuth()
@Controller('orders')
export class TrackingController {
  private readonly logger = new Logger(TrackingController.name);

  constructor(private readonly trackingService: TrackingService) {}

  @Get(':id/track')
  @SkipThrottle()
  @Roles(UserRole.customer, UserRole.admin)
  @ApiProduces('text/event-stream')
  @ApiOperation({
    summary: 'Subscribe to real-time SSE order tracking, rider location, and ETA updates',
  })
  async trackOrder(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) orderId: string,
    @Res() res: Response,
  ): Promise<void> {
    const snapshot = await this.trackingService.getInitialSnapshot(user, orderId);

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const writeEvent = (event: string, data: Record<string, unknown>) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    // Emit initial grounded snapshot immediately.
    writeEvent('connected', {
      order_id: snapshot.order.id,
      status: snapshot.order.status,
      rider_id: snapshot.order.rider_id,
      restaurant: snapshot.order.restaurant,
      delivery_latitude: snapshot.order.delivery_latitude,
      delivery_longitude: snapshot.order.delivery_longitude,
      timestamp: new Date().toISOString(),
    });

    writeEvent('order.status', {
      order_id: snapshot.order.id,
      status: snapshot.order.status,
      rider_id: snapshot.order.rider_id,
    });

    if (snapshot.riderLocation) {
      writeEvent('rider.location', snapshot.riderLocation);
    }

    writeEvent('order.eta', snapshot.eta);

    if (snapshot.order.status === OrderStatus.DELIVERED) {
      writeEvent('order.delivered', {
        order_id: snapshot.order.id,
        status: OrderStatus.DELIVERED,
      });
      res.end();
      return;
    }

    let cleanedUp = false;
    let heartbeatTimer: NodeJS.Timeout | null = null;
    let unsubscribe: (() => Promise<void>) | null = null;

    const cleanup = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (unsubscribe) {
        await unsubscribe().catch(() => undefined);
        unsubscribe = null;
      }
      if (!res.writableEnded) {
        res.end();
      }
    };

    try {
      unsubscribe = await this.trackingService.subscribe(
        orderId,
        (msg: TrackingEventMessage) => {
          writeEvent(msg.type, {
            ...msg.data,
            timestamp: msg.timestamp,
          });

          if (msg.type === 'order.delivered') {
            setTimeout(() => {
              void cleanup();
            }, 100);
          }
        },
      );
    } catch (err) {
      this.logger.error(
        `Failed to subscribe SSE for order=${orderId}: ${(err as Error).message}`,
      );
      await cleanup();
      return;
    }

    // Periodic heartbeat to keep connections open through proxies/load balancers.
    heartbeatTimer = setInterval(() => {
      writeEvent('heartbeat', {
        order_id: orderId,
        timestamp: new Date().toISOString(),
      });
    }, 15_000);

    res.on('close', () => {
      void cleanup();
    });
    res.on('error', () => {
      void cleanup();
    });
  }
}
