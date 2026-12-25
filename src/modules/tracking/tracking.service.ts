import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, UserRole } from '@prisma/client';
import Redis from 'ioredis';
import { AuthUser } from '../../common/decorators/current-user.decorator';
import { calculateEta } from '../../common/utils/geo.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { REDIS_KEYS } from '../../infrastructure/redis/redis.constants';
import { RedisService } from '../../infrastructure/redis/redis.service';

export interface TrackingEventMessage {
  type: string;
  orderId: string;
  data: Record<string, unknown>;
  timestamp: string;
}

type EventListener = (msg: TrackingEventMessage) => void;

@Injectable()
export class TrackingService implements OnModuleDestroy {
  private readonly logger = new Logger(TrackingService.name);
  private subscriber: Redis | null = null;
  private readonly listeners = new Map<string, Set<EventListener>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly configService: ConfigService,
  ) {}

  async onModuleDestroy(): Promise<void> {
    if (this.subscriber) {
      await this.subscriber.quit().catch(() => this.subscriber?.disconnect());
      this.subscriber = null;
    }
    this.listeners.clear();
  }

  private get offlineAfterSeconds(): number {
    return this.configService.get<number>('riderOfflineAfterSeconds') ?? 60;
  }

  private get avgSpeedKmh(): number {
    return this.configService.get<number>('riderAvgSpeedKmh') ?? 25;
  }

  private ensureSubscriber(): Redis {
    if (!this.subscriber) {
      this.subscriber = this.redis.createSubscriber();
      this.subscriber.on('message', (channel: string, rawMessage: string) => {
        const set = this.listeners.get(channel);
        if (!set || set.size === 0) return;
        try {
          const parsed = JSON.parse(rawMessage) as TrackingEventMessage;
          for (const listener of set) {
            listener(parsed);
          }
        } catch (err) {
          this.logger.warn(
            `Failed to parse pub/sub event on ${channel}: ${(err as Error).message}`,
          );
        }
      });
    }
    return this.subscriber;
  }

  async subscribe(orderId: string, listener: EventListener): Promise<() => Promise<void>> {
    const channel = REDIS_KEYS.orderEventsChannel(orderId);
    const sub = this.ensureSubscriber();
    let set = this.listeners.get(channel);
    const isFirstListener = !set;

    if (!set) {
      set = new Set<EventListener>();
      this.listeners.set(channel, set);
    }
    set.add(listener);

    if (isFirstListener) {
      await sub.subscribe(channel);
    }

    return async () => {
      const current = this.listeners.get(channel);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(channel);
        await sub.unsubscribe(channel).catch(() => undefined);
      }
    };
  }

  async getInitialSnapshot(user: AuthUser, orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: {
          select: { id: true, name: true, latitude: true, longitude: true },
        },
      },
    });

    if (!order) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found.',
      });
    }

    if (
      user.role !== UserRole.admin &&
      !(user.role === UserRole.customer && order.customerId === user.customerId)
    ) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not have permission to track this order.',
      });
    }

    const riderLocation = order.riderId
      ? await this.redis.getRiderLocation(order.riderId)
      : null;

    const isStale = riderLocation
      ? Date.now() - riderLocation.lastSeenMs > this.offlineAfterSeconds * 1000
      : true;

    const destination =
      order.status === OrderStatus.PICKED_UP
        ? { lat: order.deliveryLatitude, lng: order.deliveryLongitude }
        : { lat: order.restaurant.latitude, lng: order.restaurant.longitude };

    const eta =
      order.status === OrderStatus.DELIVERED
        ? { available: true, distanceKm: 0, etaMinutes: 0, etaSeconds: 0 }
        : order.status === OrderStatus.CANCELLED
          ? {
              available: false,
              distanceKm: null,
              etaMinutes: null,
              etaSeconds: null,
              reason: 'Order was cancelled.',
            }
          : !order.riderId
            ? {
                available: false,
                distanceKm: null,
                etaMinutes: null,
                etaSeconds: null,
                reason: 'No rider assigned yet.',
              }
            : calculateEta(
                riderLocation
                  ? { lat: riderLocation.lat, lng: riderLocation.lng }
                  : null,
                destination,
                this.avgSpeedKmh,
                isStale,
              );

    return {
      order: {
        id: order.id,
        status: order.status,
        rider_id: order.riderId,
        restaurant: order.restaurant,
        delivery_latitude: order.deliveryLatitude,
        delivery_longitude: order.deliveryLongitude,
      },
      riderLocation: riderLocation
        ? {
            order_id: order.id,
            rider_id: order.riderId,
            lat: riderLocation.lat,
            lng: riderLocation.lng,
            heading: riderLocation.heading,
            speed: riderLocation.speed,
            updated_at: riderLocation.updatedAt,
            stale: isStale,
          }
        : null,
      eta: {
        order_id: order.id,
        leg:
          order.status === OrderStatus.PICKED_UP
            ? 'to_customer'
            : 'to_restaurant',
        status: eta.available ? 'AVAILABLE' : 'UNAVAILABLE',
        eta_minutes: eta.etaMinutes,
        eta_seconds: eta.etaSeconds,
        distance_km: eta.distanceKm,
        reason: eta.reason ?? null,
      },
    };
  }
}
