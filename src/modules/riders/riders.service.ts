import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, UserRole } from '@prisma/client';
import { AuthUser } from '../../common/decorators/current-user.decorator';
import { calculateEta, smoothCoordinates } from '../../common/utils/geo.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { UpdateRiderLocationDto } from './dto/rider.dto';

@Injectable()
export class RidersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly configService: ConfigService,
  ) {}

  private get smoothingAlpha(): number {
    return this.configService.get<number>('gpsSmoothingAlpha') ?? 0.7;
  }

  private get avgSpeedKmh(): number {
    return this.configService.get<number>('riderAvgSpeedKmh') ?? 25;
  }

  async updateLocation(
    user: AuthUser,
    riderId: string,
    dto: UpdateRiderLocationDto,
  ) {
    if (user.role === UserRole.rider && user.riderId !== riderId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'A rider can only update their own location.',
      });
    }

    // Grab previous reading for EMA GPS smoothing.
    const previous = await this.redis.getRiderLocation(riderId);
    const smoothed = smoothCoordinates(
      previous ? { lat: previous.lat, lng: previous.lng } : null,
      { lat: dto.lat, lng: dto.lng },
      this.smoothingAlpha,
    );

    // 1. Write latest location to Redis GEO + seen sorted set + metadata hash (1 pipeline).
    const nowMs = await this.redis.updateRiderLocation(
      riderId,
      smoothed.lat,
      smoothed.lng,
      dto.heading,
      dto.speed,
    );

    // 2. Throttle PostgreSQL writes to at most once every 15s (always writes on first ping!).
    const shouldSync = await this.redis.shouldSyncRiderToDb(riderId, 15);
    if (shouldSync) {
      const updated = await this.prisma.rider.updateMany({
        where: { id: riderId },
        data: {
          isOnline: true,
          lastSeenAt: new Date(nowMs),
        },
      });
      if (updated.count === 0) {
        throw new NotFoundException({
          code: 'RIDER_NOT_FOUND',
          message: 'Rider not found.',
        });
      }
    }

    // 3. Fan out live location + recalculated ETA to all active assigned orders.
    let activeOrderIds = await this.redis.getRiderActiveOrders(riderId);
    if (activeOrderIds.length > 0) {
      const activeOrders = await this.prisma.order.findMany({
        where: {
          id: { in: activeOrderIds },
          status: { in: [OrderStatus.READY, OrderStatus.PICKED_UP] },
          riderId,
        },
        select: {
          id: true,
          status: true,
          deliveryLatitude: true,
          deliveryLongitude: true,
          restaurant: { select: { latitude: true, longitude: true } },
        },
      });

      const validIds = new Set(activeOrders.map((o) => o.id));
      for (const staleId of activeOrderIds) {
        if (!validIds.has(staleId)) {
          await this.redis.removeRiderActiveOrder(riderId, staleId);
        }
      }

      const speedKmh =
        dto.speed && dto.speed > 5 ? dto.speed : this.avgSpeedKmh;

      await Promise.all(
        activeOrders.flatMap((order) => {
          // Before pickup -> ETA to restaurant + restaurant-to-customer estimate.
          // After pickup -> ETA straight to customer delivery coordinates.
          const destination =
            order.status === OrderStatus.PICKED_UP
              ? { lat: order.deliveryLatitude, lng: order.deliveryLongitude }
              : { lat: order.restaurant.latitude, lng: order.restaurant.longitude };

          const eta = calculateEta(smoothed, destination, speedKmh, false);
          const leg =
            order.status === OrderStatus.PICKED_UP ? 'to_customer' : 'to_restaurant';

          return [
            this.redis.publishOrderEvent(order.id, 'rider.location', {
              order_id: order.id,
              rider_id: riderId,
              lat: smoothed.lat,
              lng: smoothed.lng,
              raw_lat: dto.lat,
              raw_lng: dto.lng,
              heading: dto.heading ?? null,
              speed: dto.speed ?? null,
              updated_at: new Date(nowMs).toISOString(),
            }),
            this.redis.publishOrderEvent(order.id, 'order.eta', {
              order_id: order.id,
              rider_id: riderId,
              leg,
              status: eta.available ? 'AVAILABLE' : 'UNAVAILABLE',
              eta_minutes: eta.etaMinutes,
              eta_seconds: eta.etaSeconds,
              distance_km: eta.distanceKm,
              reason: eta.reason ?? null,
            }),
          ];
        }),
      );
    }

    return {
      rider_id: riderId,
      lat: smoothed.lat,
      lng: smoothed.lng,
      heading: dto.heading ?? null,
      speed: dto.speed ?? null,
      is_online: true,
      last_seen_at: new Date(nowMs).toISOString(),
    };
  }

  async getRider(user: AuthUser, riderId: string) {
    if (user.role === UserRole.rider && user.riderId !== riderId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You can only view your own profile.',
      });
    }
    const rider = await this.prisma.rider.findUnique({
      where: { id: riderId },
      include: {
        user: { select: { name: true, email: true } },
      },
    });
    if (!rider) {
      throw new NotFoundException({
        code: 'RIDER_NOT_FOUND',
        message: 'Rider not found.',
      });
    }
    const location = await this.redis.getRiderLocation(riderId);

    return {
      id: rider.id,
      name: rider.user.name,
      email: rider.user.email,
      capacity: rider.capacity,
      active_load: rider.activeLoad,
      available_capacity: rider.capacity - rider.activeLoad,
      is_online: rider.isOnline,
      last_seen_at: rider.lastSeenAt,
      location: location
        ? {
            lat: location.lat,
            lng: location.lng,
            heading: location.heading,
            speed: location.speed,
            updated_at: location.updatedAt,
          }
        : null,
    };
  }

  async updateOnlineStatus(
    user: AuthUser,
    riderId: string,
    isOnline: boolean,
  ) {
    if (user.role === UserRole.rider && user.riderId !== riderId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You can only update your own online status.',
      });
    }
    const rider = await this.prisma.rider.update({
      where: { id: riderId },
      data: {
        isOnline,
        ...(isOnline ? { lastSeenAt: new Date() } : {}),
      },
    });

    if (!isOnline) {
      await this.redis.removeRiderFromGeo(riderId);
    }

    return {
      id: rider.id,
      is_online: rider.isOnline,
      last_seen_at: rider.lastSeenAt,
    };
  }
}
