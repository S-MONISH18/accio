import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { REDIS_KEYS } from './redis.constants';

export interface RiderLocationData {
  lat: number;
  lng: number;
  heading?: number | null;
  speed?: number | null;
  updatedAt: string;
  lastSeenMs: number;
}

export interface NearbyRider {
  riderId: string;
  distanceKm: number;
}

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  public readonly client: Redis;
  private readonly redisUrl: string;

  constructor(private readonly configService: ConfigService) {
    this.redisUrl =
      this.configService.get<string>('redisUrl') || 'redis://localhost:6379';
    this.client = new Redis(this.redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      lazyConnect: false,
    });
    this.client.on('error', (err) => {
      this.logger.error(`Redis error: ${err.message}`);
    });
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.client.ping();
      this.logger.log('Connected to Redis');
    } catch (err) {
      this.logger.error(`Failed initial Redis ping: ${(err as Error).message}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.quit().catch(() => this.client.disconnect());
  }

  createSubscriber(): Redis {
    const sub = new Redis(this.redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    });
    sub.on('error', (err) => {
      this.logger.error(`Redis subscriber error: ${err.message}`);
    });
    return sub;
  }

  async isHealthy(): Promise<boolean> {
    try {
      const pong = await this.client.ping();
      return pong === 'PONG';
    } catch {
      return false;
    }
  }

  /**
   * Store latest rider location in Redis GEO + seen sorted set + metadata hash
   * using a single pipelined round trip.
   */
  async updateRiderLocation(
    riderId: string,
    lat: number,
    lng: number,
    heading?: number,
    speed?: number,
    ttlSeconds = 300,
  ): Promise<number> {
    const nowMs = Date.now();
    const updatedAt = new Date(nowMs).toISOString();
    const metaKey = REDIS_KEYS.riderLocationMeta(riderId);

    const pipeline = this.client.pipeline();
    pipeline.geoadd(REDIS_KEYS.RIDER_LOCATIONS, lng, lat, riderId);
    pipeline.zadd(REDIS_KEYS.RIDER_SEEN, nowMs, riderId);

    const fields: Record<string, string> = {
      lat: String(lat),
      lng: String(lng),
      updatedAt,
      lastSeenMs: String(nowMs),
    };
    if (heading !== undefined && heading !== null) {
      fields.heading = String(heading);
    }
    if (speed !== undefined && speed !== null) {
      fields.speed = String(speed);
    }
    pipeline.hset(metaKey, fields);
    pipeline.expire(metaKey, ttlSeconds);

    await pipeline.exec();
    return nowMs;
  }

  /**
   * Throttle PostgreSQL last_seen_at writes during high-frequency GPS pings.
   * Returns true if the caller should sync PostgreSQL now (first ping or TTL elapsed).
   */
  async shouldSyncRiderToDb(riderId: string, intervalSeconds = 15): Promise<boolean> {
    const res = await this.client.set(
      REDIS_KEYS.riderDbSyncLock(riderId),
      '1',
      'EX',
      intervalSeconds,
      'NX',
    );
    return res === 'OK';
  }

  async getRiderLocation(riderId: string): Promise<RiderLocationData | null> {
    const data = await this.client.hgetall(REDIS_KEYS.riderLocationMeta(riderId));
    if (!data || !data.lat || !data.lng) {
      return null;
    }
    return {
      lat: parseFloat(data.lat),
      lng: parseFloat(data.lng),
      heading: data.heading !== undefined ? parseFloat(data.heading) : null,
      speed: data.speed !== undefined ? parseFloat(data.speed) : null,
      updatedAt: data.updatedAt,
      lastSeenMs: data.lastSeenMs ? Number(data.lastSeenMs) : 0,
    };
  }

  async getNearestRiders(
    lng: number,
    lat: number,
    radiusKm: number,
    count = 100,
  ): Promise<NearbyRider[]> {
    const result = (await this.client.geosearch(
      REDIS_KEYS.RIDER_LOCATIONS,
      'FROMLONLAT',
      lng,
      lat,
      'BYRADIUS',
      radiusKm,
      'km',
      'ASC',
      'COUNT',
      count,
      'WITHDIST',
    )) as Array<[string, string]>;

    if (!Array.isArray(result)) {
      return [];
    }

    return result.map(([riderId, dist]) => ({
      riderId,
      distanceKm: parseFloat(dist),
    }));
  }

  async getRiderLastSeenMap(riderIds: string[]): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (riderIds.length === 0) {
      return map;
    }

    const pipeline = this.client.pipeline();
    for (const id of riderIds) {
      pipeline.zscore(REDIS_KEYS.RIDER_SEEN, id);
    }
    const results = await pipeline.exec();
    if (!results) {
      return map;
    }
    for (let i = 0; i < riderIds.length; i++) {
      const [err, score] = results[i];
      if (!err && score !== null && score !== undefined) {
        map.set(riderIds[i], Number(score));
      }
    }
    return map;
  }

  async getStaleRiderIds(cutoffMs: number, limit = 500): Promise<string[]> {
    return this.client.zrangebyscore(
      REDIS_KEYS.RIDER_SEEN,
      '-inf',
      cutoffMs,
      'LIMIT',
      0,
      limit,
    );
  }

  async removeRiderFromGeo(riderId: string): Promise<void> {
    const pipeline = this.client.pipeline();
    pipeline.zrem(REDIS_KEYS.RIDER_LOCATIONS, riderId);
    pipeline.zrem(REDIS_KEYS.RIDER_SEEN, riderId);
    await pipeline.exec();
  }

  async addRiderActiveOrder(riderId: string, orderId: string): Promise<void> {
    await this.client.sadd(REDIS_KEYS.riderActiveOrders(riderId), orderId);
  }

  async removeRiderActiveOrder(riderId: string, orderId: string): Promise<void> {
    await this.client.srem(REDIS_KEYS.riderActiveOrders(riderId), orderId);
  }

  async getRiderActiveOrders(riderId: string): Promise<string[]> {
    return this.client.smembers(REDIS_KEYS.riderActiveOrders(riderId));
  }

  async publishOrderEvent(
    orderId: string,
    eventType: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const payload = JSON.stringify({
      type: eventType,
      orderId,
      data,
      timestamp: new Date().toISOString(),
    });
    await this.client.publish(REDIS_KEYS.orderEventsChannel(orderId), payload);
  }

  async publishRiderOfferEvent(
    riderId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const payload = JSON.stringify({
      riderId,
      data,
      timestamp: new Date().toISOString(),
    });
    await this.client.publish(REDIS_KEYS.riderOffersChannel(riderId), payload);
  }
}
