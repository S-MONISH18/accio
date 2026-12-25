import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DispatchOfferStatus,
  OrderStatus,
  Prisma,
  UserRole,
} from '@prisma/client';
import { AuthUser } from '../../common/decorators/current-user.decorator';
import { haversineDistanceKm } from '../../common/utils/geo.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { QueueService } from '../../infrastructure/queue/queue.service';
import { REDIS_KEYS } from '../../infrastructure/redis/redis.constants';
import { RedisService } from '../../infrastructure/redis/redis.service';

@Injectable()
export class DispatchService {
  private readonly logger = new Logger(DispatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly queue: QueueService,
    private readonly configService: ConfigService,
  ) {}

  private get radiusKm(): number {
    return this.configService.get<number>('dispatchRadiusKm') ?? 5;
  }

  private get offerTimeoutSeconds(): number {
    return this.configService.get<number>('dispatchOfferTimeoutSeconds') ?? 30;
  }

  private get maxRetries(): number {
    return this.configService.get<number>('dispatchMaxRetries') ?? 10;
  }

  private get offlineAfterSeconds(): number {
    return this.configService.get<number>('riderOfflineAfterSeconds') ?? 60;
  }

  /**
   * Core asynchronous dispatch algorithm executed ONLY by the BullMQ worker.
   * Never invoked synchronously inside HTTP request handlers.
   */
  async dispatchOrder(orderId: string, attempt = 0): Promise<{
    assigned: boolean;
    offerId?: string;
    riderId?: string;
    reason?: string;
  }> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: {
          select: { id: true, name: true, latitude: true, longitude: true },
        },
        offers: {
          select: { id: true, riderId: true, status: true, expiresAt: true },
        },
      },
    });

    if (!order) {
      return { assigned: false, reason: 'ORDER_NOT_FOUND' };
    }

    if (order.status !== OrderStatus.READY || order.riderId !== null) {
      return { assigned: false, reason: 'ORDER_NOT_DISPATCHABLE' };
    }

    const now = new Date();

    // Check existing PENDING offer (at most 1 exists thanks to partial unique index).
    const activeOffer = order.offers.find(
      (o) => o.status === DispatchOfferStatus.PENDING,
    );
    if (activeOffer) {
      if (activeOffer.expiresAt > now) {
        const remainingMs = activeOffer.expiresAt.getTime() - now.getTime();
        await this.queue.enqueueOfferTimeout(activeOffer.id, orderId, remainingMs);
        return {
          assigned: false,
          offerId: activeOffer.id,
          riderId: activeOffer.riderId,
          reason: 'ACTIVE_OFFER_EXISTS',
        };
      }
      // Expire stale pending offer atomically before picking next candidate.
      await this.expireOffer(activeOffer.id, orderId, false);
    }

    // Exclude riders who already declined, timed out, or hold a pending offer on this order.
    const excludedRiderIds = new Set(
      order.offers
        .filter(
          (o) =>
            o.status === DispatchOfferStatus.EXPIRED ||
            o.status === DispatchOfferStatus.REJECTED ||
            o.status === DispatchOfferStatus.PENDING,
        )
        .map((o) => o.riderId),
    );

    // 1. Query nearest riders from Redis GEOSEARCH.
    const nearby = await this.redis.getNearestRiders(
      order.restaurant.longitude,
      order.restaurant.latitude,
      this.radiusKm,
      150,
    );

    const freshCutoffMs = Date.now() - this.offlineAfterSeconds * 1000;
    const distanceByRider = new Map<string, number>();
    const candidateIds: string[] = [];

    for (const item of nearby) {
      if (!excludedRiderIds.has(item.riderId)) {
        distanceByRider.set(item.riderId, item.distanceKm);
        candidateIds.push(item.riderId);
      }
    }

    // 2. Filter by Redis last-seen timestamp (< 60s old).
    const seenMap = await this.redis.getRiderLastSeenMap(candidateIds);
    const freshCandidateIds = candidateIds.filter((id) => {
      const seenMs = seenMap.get(id);
      return seenMs !== undefined && seenMs >= freshCutoffMs;
    });

    if (freshCandidateIds.length === 0) {
      return this.handleNoEligibleRider(orderId, attempt);
    }

    // 3. Validate online state, last_seen_at, and effective available capacity (active_load + pending offers < capacity).
    const dbCutoff = new Date(freshCutoffMs);
    const [eligibleRiders, pendingCounts] = await Promise.all([
      this.prisma.rider.findMany({
        where: {
          id: { in: freshCandidateIds },
          isOnline: true,
          lastSeenAt: { gte: dbCutoff },
        },
        select: {
          id: true,
          capacity: true,
          activeLoad: true,
        },
      }),
      this.prisma.dispatchOffer.groupBy({
        by: ['riderId'],
        where: {
          riderId: { in: freshCandidateIds },
          status: DispatchOfferStatus.PENDING,
          expiresAt: { gt: now },
        },
        _count: { _all: true },
      }),
    ]);

    const pendingByRider = new Map<string, number>(
      pendingCounts.map((row) => [row.riderId, row._count._all]),
    );

    const sortedCandidates = eligibleRiders
      .filter((r) => r.activeLoad + (pendingByRider.get(r.id) ?? 0) < r.capacity)
      .sort((a, b) => {
        const distA = distanceByRider.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const distB = distanceByRider.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        if (Math.abs(distA - distB) > 0.001) {
          return distA - distB;
        }
        // Tie-break by lower load ratio, then deterministic ID.
        const loadRatioA = a.activeLoad / a.capacity;
        const loadRatioB = b.activeLoad / b.capacity;
        if (loadRatioA !== loadRatioB) {
          return loadRatioA - loadRatioB;
        }
        return a.id.localeCompare(b.id);
      });

    if (sortedCandidates.length === 0) {
      return this.handleNoEligibleRider(orderId, attempt);
    }

    const timeoutSeconds = this.offerTimeoutSeconds;

    // 4. Try creating a single active offer for candidates in distance order.
    for (const candidate of sortedCandidates) {
      try {
        const created = await this.prisma.$transaction(async (tx) => {
          // Lock order row to serialize competing dispatch workers.
          const orderRows = await tx.$queryRaw<
            Array<{ id: string; status: OrderStatus; rider_id: string | null }>
          >`
            SELECT id, status, rider_id
            FROM orders
            WHERE id = ${orderId}::uuid
            FOR UPDATE
          `;
          if (orderRows.length === 0) return null;
          if (
            orderRows[0].status !== OrderStatus.READY ||
            orderRows[0].rider_id !== null
          ) {
            return { aborted: true as const, reason: 'ORDER_NOT_DISPATCHABLE' };
          }

          // Re-verify rider eligibility under row lock to prevent over-offering one rider.
          const riderRows = await tx.$queryRaw<
            Array<{
              id: string;
              capacity: number;
              active_load: number;
              is_online: boolean;
              last_seen_at: Date | null;
            }>
          >`
            SELECT id, capacity, active_load, is_online, last_seen_at
            FROM riders
            WHERE id = ${candidate.id}::uuid
            FOR UPDATE
          `;
          if (riderRows.length === 0) return null;
          const r = riderRows[0];
          const isFresh =
            r.last_seen_at !== null &&
            r.last_seen_at.getTime() >= Date.now() - this.offlineAfterSeconds * 1000;
          if (!r.is_online || !isFresh || r.active_load >= r.capacity) {
            return null;
          }

          const activePendingForRider = await tx.dispatchOffer.count({
            where: {
              riderId: candidate.id,
              status: DispatchOfferStatus.PENDING,
              expiresAt: { gt: new Date() },
            },
          });
          if (r.active_load + activePendingForRider >= r.capacity) {
            return null;
          }

          // Check no active offer exists (backed by partial unique index uq_active_offer_per_order).
          const existingPending = await tx.dispatchOffer.findFirst({
            where: { orderId, status: DispatchOfferStatus.PENDING },
            select: { id: true },
          });
          if (existingPending) {
            return { aborted: true as const, reason: 'ACTIVE_OFFER_EXISTS' };
          }

          // Compute expires_at using PostgreSQL NOW() clock for consistency with acceptance checks.
          const offerRows = await tx.$queryRaw<
            Array<{ id: string; expires_at: Date }>
          >`
            INSERT INTO dispatch_offers (id, order_id, rider_id, status, expires_at, created_at)
            VALUES (
              gen_random_uuid(),
              ${orderId}::uuid,
              ${candidate.id}::uuid,
              'PENDING',
              NOW() + make_interval(secs => ${timeoutSeconds}),
              NOW()
            )
            RETURNING id, expires_at
          `;

          const offer = offerRows[0];
          const distanceKm = distanceByRider.get(candidate.id) ?? null;

          await tx.orderEvent.create({
            data: {
              orderId,
              eventType: 'DISPATCH_OFFER_CREATED',
              payload: {
                offer_id: offer.id,
                rider_id: candidate.id,
                distance_km:
                  distanceKm !== null ? Math.round(distanceKm * 100) / 100 : null,
                expires_at: offer.expires_at.toISOString(),
                attempt,
              },
            },
          });

          return {
            aborted: false as const,
            offerId: offer.id,
            riderId: candidate.id,
            expiresAt: offer.expires_at,
            distanceKm,
          };
        });

        if (!created) {
          continue;
        }
        if (created.aborted) {
          return { assigned: false, reason: created.reason };
        }

        // Notify rider & order subscribers after commit.
        await Promise.all([
          this.redis.publishRiderOfferEvent(created.riderId, {
            event: 'offer.created',
            offer_id: created.offerId,
            order_id: orderId,
            expires_at: created.expiresAt.toISOString(),
            distance_km: created.distanceKm,
          }),
          this.redis.publishOrderEvent(orderId, 'order.status', {
            order_id: orderId,
            status: OrderStatus.READY,
            dispatch_status: 'OFFER_SENT',
            offer_id: created.offerId,
          }),
          this.queue.enqueueOfferTimeout(
            created.offerId,
            orderId,
            timeoutSeconds * 1000,
          ),
        ]);

        this.logger.log(
          `Created offer ${created.offerId} for order=${orderId} rider=${created.riderId} dist=${created.distanceKm?.toFixed(2)}km`,
        );

        return {
          assigned: false,
          offerId: created.offerId,
          riderId: created.riderId,
          reason: 'OFFER_CREATED',
        };
      } catch (err) {
        // Unique index violation (uq_active_offer_per_order) => another worker won the race.
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          (err.code === 'P2002' || err.message.includes('uq_active_offer_per_order'))
        ) {
          return { assigned: false, reason: 'ACTIVE_OFFER_EXISTS' };
        }
        // Raw query unique constraint violation (23505).
        if (
          err instanceof Error &&
          (err.message.includes('23505') ||
            err.message.includes('uq_active_offer_per_order'))
        ) {
          return { assigned: false, reason: 'ACTIVE_OFFER_EXISTS' };
        }
        throw err;
      }
    }

    return this.handleNoEligibleRider(orderId, attempt);
  }

  private async handleNoEligibleRider(orderId: string, attempt: number) {
    // Throttle NO_RIDER_AVAILABLE audit events to avoid log spam during retries.
    const shouldLog = await this.redis.client.set(
      REDIS_KEYS.noRiderLogThrottle(orderId),
      '1',
      'EX',
      15,
      'NX',
    );
    if (shouldLog === 'OK') {
      await this.prisma.orderEvent.create({
        data: {
          orderId,
          eventType: 'NO_RIDER_AVAILABLE',
          payload: { attempt, radius_km: this.radiusKm },
        },
      });
    }

    if (attempt < this.maxRetries) {
      const backoffMs = Math.min(30_000, 2_000 * Math.pow(1.6, attempt));
      await this.queue.enqueueDispatchOrder(orderId, attempt + 1, Math.round(backoffMs));
      this.logger.warn(
        `No eligible rider for order=${orderId} (attempt ${attempt}); retrying in ${Math.round(backoffMs)}ms`,
      );
      return { assigned: false, reason: 'RETRY_SCHEDULED' };
    }

    this.logger.error(
      `No eligible rider found for order=${orderId} after ${attempt} attempts.`,
    );
    return { assigned: false, reason: 'NO_RIDER_AVAILABLE' };
  }

  /**
   * Atomically expire a PENDING offer if its DB expiration time has passed.
   * Optionally enqueues the next dispatch attempt immediately.
   */
  async expireOffer(
    offerId: string,
    orderId: string,
    enqueueNext = true,
  ): Promise<boolean> {
    const expiredResult = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{
          id: string;
          order_id: string;
          rider_id: string;
          status: DispatchOfferStatus;
          expires_at: Date;
          is_expired: boolean;
        }>
      >`
        SELECT id, order_id, rider_id, status, expires_at, (expires_at <= NOW()) AS is_expired
        FROM dispatch_offers
        WHERE id = ${offerId}::uuid
        FOR UPDATE
      `;

      if (rows.length === 0) return { expired: false as const, remainingMs: 0 };
      const offer = rows[0];
      if (offer.status !== DispatchOfferStatus.PENDING) {
        return { expired: false as const, remainingMs: 0 };
      }

      if (!offer.is_expired) {
        const remainingMs = Math.max(250, offer.expires_at.getTime() - Date.now());
        return { expired: false as const, remainingMs };
      }

      await tx.$executeRaw`
        UPDATE dispatch_offers
        SET status = 'EXPIRED'
        WHERE id = ${offerId}::uuid AND status = 'PENDING' AND expires_at <= NOW()
      `;

      await tx.orderEvent.create({
        data: {
          orderId: offer.order_id,
          eventType: 'DISPATCH_OFFER_EXPIRED',
          payload: { offer_id: offer.id, rider_id: offer.rider_id },
        },
      });

      return { expired: true as const, remainingMs: 0 };
    });

    if (!expiredResult.expired && expiredResult.remainingMs > 0) {
      await this.queue.enqueueOfferTimeout(
        offerId,
        orderId,
        expiredResult.remainingMs,
      );
      return false;
    }

    if (expiredResult.expired && enqueueNext) {
      await this.queue.enqueueDispatchOrder(orderId, 0, 0);
    }

    return expiredResult.expired;
  }

  /**
   * Transaction-safe, deadlock-free, race-proof offer acceptance.
   * Lock ordering: orders -> dispatch_offers -> riders.
   * Guaranteed properties:
   *  - Never assigns two riders to the same order.
   *  - Never exceeds rider capacity.
   *  - Rejects expired offers using PostgreSQL NOW() clock even if worker is delayed.
   *  - Idempotent for the winning rider.
   */
  async acceptOffer(user: AuthUser, riderId: string, offerId: string) {
    if (user.role === UserRole.rider && user.riderId !== riderId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You can only accept your own offers.',
      });
    }

    // Preliminary lookup to determine orderId for consistent lock ordering.
    const offerLookup = await this.prisma.dispatchOffer.findUnique({
      where: { id: offerId },
      select: { id: true, orderId: true, riderId: true },
    });

    if (!offerLookup) {
      throw new NotFoundException({
        code: 'OFFER_NOT_FOUND',
        message: 'Dispatch offer not found.',
      });
    }

    if (offerLookup.riderId !== riderId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'This offer does not belong to you.',
      });
    }

    const offlineSecs = this.offlineAfterSeconds;

    type TxOutcome =
      | { ok: true; idempotent: boolean; orderId: string; assignedAt: Date; capacity: number; activeLoad: number }
      | { ok: false; code: string; message: string; expiredNow?: boolean };

    const outcome = await this.prisma.$transaction(async (tx): Promise<TxOutcome> => {
      // 1. Lock order row FIRST (consistent lock ordering prevents deadlocks).
      const orderRows = await tx.$queryRaw<
        Array<{ id: string; status: OrderStatus; rider_id: string | null }>
      >`
        SELECT id, status, rider_id
        FROM orders
        WHERE id = ${offerLookup.orderId}::uuid
        FOR UPDATE
      `;
      if (orderRows.length === 0) {
        return { ok: false, code: 'ORDER_NOT_FOUND', message: 'Order not found.' };
      }
      const order = orderRows[0];

      // 2. Lock offer row SECOND.
      const offerRows = await tx.$queryRaw<
        Array<{
          id: string;
          order_id: string;
          rider_id: string;
          status: DispatchOfferStatus;
          expires_at: Date;
          is_expired: boolean;
        }>
      >`
        SELECT id, order_id, rider_id, status, expires_at, (expires_at <= NOW()) AS is_expired
        FROM dispatch_offers
        WHERE id = ${offerId}::uuid
        FOR UPDATE
      `;
      if (offerRows.length === 0) {
        return { ok: false, code: 'OFFER_NOT_FOUND', message: 'Offer not found.' };
      }
      const offer = offerRows[0];

      // 3. Idempotent replay by the already-assigned winning rider.
      if (
        offer.status === DispatchOfferStatus.ACCEPTED &&
        order.rider_id === riderId
      ) {
        const riderRow = await tx.rider.findUnique({
          where: { id: riderId },
          select: { capacity: true, activeLoad: true },
        });
        return {
          ok: true,
          idempotent: true,
          orderId: order.id,
          assignedAt: new Date(),
          capacity: riderRow?.capacity ?? 0,
          activeLoad: riderRow?.activeLoad ?? 0,
        };
      }

      if (offer.status !== DispatchOfferStatus.PENDING) {
        return {
          ok: false,
          code: 'OFFER_NOT_ACTIVE',
          message: `Offer cannot be accepted because its status is ${offer.status}.`,
        };
      }

      // 4. Enforce expiration using PostgreSQL NOW() clock (even if timeout worker is late!).
      if (offer.is_expired) {
        await tx.$executeRaw`
          UPDATE dispatch_offers
          SET status = 'EXPIRED'
          WHERE id = ${offerId}::uuid AND status = 'PENDING'
        `;
        await tx.orderEvent.create({
          data: {
            orderId: order.id,
            eventType: 'DISPATCH_OFFER_EXPIRED',
            payload: { offer_id: offerId, rider_id: riderId, reason: 'late_acceptance' },
          },
        });
        return {
          ok: false,
          code: 'OFFER_EXPIRED',
          message: 'Offer has expired and can no longer be accepted.',
          expiredNow: true,
        };
      }

      if (order.status !== OrderStatus.READY) {
        return {
          ok: false,
          code: 'ORDER_NOT_READY',
          message: `Order cannot be accepted when status is ${order.status}.`,
        };
      }

      if (order.rider_id !== null) {
        return {
          ok: false,
          code: 'ORDER_ALREADY_ASSIGNED',
          message: 'Order has already been assigned to another rider.',
        };
      }

      // 5. Atomically check eligibility & reserve rider capacity (lock row + conditional UPDATE).
      const reservedRows = await tx.$queryRaw<
        Array<{ id: string; capacity: number; active_load: number }>
      >`
        UPDATE riders
        SET active_load = active_load + 1
        WHERE id = ${riderId}::uuid
          AND is_online = true
          AND last_seen_at >= NOW() - make_interval(secs => ${offlineSecs})
          AND active_load < capacity
        RETURNING id, capacity, active_load
      `;

      if (reservedRows.length === 0) {
        const riderInfo = await tx.rider.findUnique({
          where: { id: riderId },
          select: { isOnline: true, lastSeenAt: true, capacity: true, activeLoad: true },
        });
        if (!riderInfo || !riderInfo.isOnline) {
          return {
            ok: false,
            code: 'RIDER_OFFLINE',
            message: 'Rider must be online to accept an offer.',
          };
        }
        if (
          !riderInfo.lastSeenAt ||
          riderInfo.lastSeenAt.getTime() < Date.now() - offlineSecs * 1000
        ) {
          return {
            ok: false,
            code: 'RIDER_STALE_LOCATION',
            message: 'Rider location is stale; update location before accepting.',
          };
        }
        return {
          ok: false,
          code: 'RIDER_AT_CAPACITY',
          message: 'Rider has no remaining capacity to accept this offer.',
        };
      }

      const reserved = reservedRows[0];

      // 6. Conditionally claim the offer (double-check status & expiry inside DB).
      const offerUpdated = await tx.$executeRaw`
        UPDATE dispatch_offers
        SET status = 'ACCEPTED', accepted_at = NOW()
        WHERE id = ${offerId}::uuid
          AND status = 'PENDING'
          AND expires_at > NOW()
      `;
      if (offerUpdated !== 1) {
        throw new ConflictException({
          code: 'OFFER_CLAIM_FAILED',
          message: 'Offer could not be claimed due to a concurrent update or expiration.',
        });
      }

      // 7. Create active assignment (enforced by partial unique index uq_active_assignment_per_order).
      const assignmentRows = await tx.$queryRaw<Array<{ assigned_at: Date }>>`
        INSERT INTO rider_assignments (id, order_id, rider_id, status, assigned_at)
        VALUES (gen_random_uuid(), ${order.id}::uuid, ${riderId}::uuid, 'ACTIVE', NOW())
        RETURNING assigned_at
      `;

      // 8. Assign rider on orders row (conditional WHERE rider_id IS NULL).
      const orderUpdated = await tx.$executeRaw`
        UPDATE orders
        SET rider_id = ${riderId}::uuid, assigned_at = NOW(), updated_at = NOW()
        WHERE id = ${order.id}::uuid AND rider_id IS NULL
      `;
      if (orderUpdated !== 1) {
        throw new ConflictException({
          code: 'ORDER_ALREADY_ASSIGNED',
          message: 'Order has already been assigned to another rider.',
        });
      }

      await tx.orderEvent.create({
        data: {
          orderId: order.id,
          eventType: 'RIDER_ASSIGNED',
          payload: {
            offer_id: offerId,
            rider_id: riderId,
            active_load: reserved.active_load,
            capacity: reserved.capacity,
          },
        },
      });

      return {
        ok: true,
        idempotent: false,
        orderId: order.id,
        assignedAt: assignmentRows[0].assigned_at,
        capacity: reserved.capacity,
        activeLoad: reserved.active_load,
      };
    }).catch((err): TxOutcome => {
      // Translate partial unique index violation (23505 / P2002) cleanly into HTTP 409.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        return {
          ok: false,
          code: 'ORDER_ALREADY_ASSIGNED',
          message: 'Order has already been assigned to another rider.',
        };
      }
      if (
        err instanceof Error &&
        (err.message.includes('23505') ||
          err.message.includes('uq_active_assignment_per_order'))
      ) {
        return {
          ok: false,
          code: 'ORDER_ALREADY_ASSIGNED',
          message: 'Order has already been assigned to another rider.',
        };
      }
      throw err;
    });

    if (!outcome.ok) {
      // If we just discovered an expired offer during acceptance, immediately enqueue next dispatch.
      if (outcome.expiredNow) {
        await this.queue.enqueueDispatchOrder(offerLookup.orderId, 0, 0);
      }
      throw new ConflictException({
        code: outcome.code,
        message: outcome.message,
      });
    }

    if (!outcome.idempotent) {
      await Promise.all([
        this.redis.addRiderActiveOrder(riderId, outcome.orderId),
        this.redis.publishOrderEvent(outcome.orderId, 'order.status', {
          order_id: outcome.orderId,
          status: OrderStatus.READY,
          dispatch_status: 'RIDER_ASSIGNED',
          rider_id: riderId,
        }),
      ]);
    }

    return {
      accepted: true,
      idempotent: outcome.idempotent,
      offer_id: offerId,
      order_id: outcome.orderId,
      rider_id: riderId,
      assigned_at: outcome.assignedAt,
      capacity: outcome.capacity,
      active_load: outcome.activeLoad,
    };
  }

  async rejectOffer(user: AuthUser, riderId: string, offerId: string) {
    if (user.role === UserRole.rider && user.riderId !== riderId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You can only reject your own offers.',
      });
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{
          id: string;
          order_id: string;
          rider_id: string;
          status: DispatchOfferStatus;
        }>
      >`
        SELECT id, order_id, rider_id, status
        FROM dispatch_offers
        WHERE id = ${offerId}::uuid
        FOR UPDATE
      `;
      if (rows.length === 0) {
        throw new NotFoundException({
          code: 'OFFER_NOT_FOUND',
          message: 'Dispatch offer not found.',
        });
      }
      const offer = rows[0];
      if (offer.rider_id !== riderId) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'This offer does not belong to you.',
        });
      }
      if (offer.status !== DispatchOfferStatus.PENDING) {
        throw new ConflictException({
          code: 'OFFER_NOT_ACTIVE',
          message: `Cannot reject offer with status ${offer.status}.`,
        });
      }

      await tx.dispatchOffer.update({
        where: { id: offerId },
        data: { status: DispatchOfferStatus.REJECTED },
      });

      await tx.orderEvent.create({
        data: {
          orderId: offer.order_id,
          eventType: 'DISPATCH_OFFER_REJECTED',
          payload: { offer_id: offerId, rider_id: riderId },
        },
      });

      return { orderId: offer.order_id };
    });

    // Immediately trigger next nearest rider lookup.
    await this.queue.enqueueDispatchOrder(result.orderId, 0, 0);

    return {
      rejected: true,
      offer_id: offerId,
      order_id: result.orderId,
    };
  }

  async getRiderOffers(user: AuthUser, riderId: string) {
    if (user.role === UserRole.rider && user.riderId !== riderId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You can only view your own offers.',
      });
    }

    const riderLoc = await this.redis.getRiderLocation(riderId);

    const offers = await this.prisma.dispatchOffer.findMany({
      where: {
        riderId,
        status: DispatchOfferStatus.PENDING,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
      include: {
        order: {
          select: {
            id: true,
            status: true,
            total: true,
            deliveryLatitude: true,
            deliveryLongitude: true,
            restaurant: {
              select: { id: true, name: true, latitude: true, longitude: true },
            },
          },
        },
      },
    });

    return {
      offers: offers.map((o) => {
        const distanceKm = riderLoc
          ? Math.round(
              haversineDistanceKm(
                { lat: riderLoc.lat, lng: riderLoc.lng },
                {
                  lat: o.order.restaurant.latitude,
                  lng: o.order.restaurant.longitude,
                },
              ) * 100,
            ) / 100
          : null;

        return {
          offer_id: o.id,
          order_id: o.orderId,
          status: o.status,
          expires_at: o.expiresAt,
          created_at: o.createdAt,
          distance_km: distanceKm,
          restaurant: o.order.restaurant,
        };
      }),
    };
  }

  /**
   * Periodic maintenance job: marks riders offline if no location ping in 60s
   * and removes stale entries from Redis GEO index.
   */
  async sweepOfflineRiders(): Promise<number> {
    const cutoffMs = Date.now() - this.offlineAfterSeconds * 1000;
    const cutoffDate = new Date(cutoffMs);

    const staleRedisIds = await this.redis.getStaleRiderIds(cutoffMs, 500);
    for (const riderId of staleRedisIds) {
      await this.redis.removeRiderFromGeo(riderId);
    }

    const updated = await this.prisma.rider.updateMany({
      where: {
        isOnline: true,
        OR: [{ lastSeenAt: null }, { lastSeenAt: { lt: cutoffDate } }],
      },
      data: {
        isOnline: false,
      },
    });

    if (updated.count > 0 || staleRedisIds.length > 0) {
      this.logger.log(
        `Offline sweep: marked ${updated.count} DB riders offline, pruned ${staleRedisIds.length} stale GEO entries.`,
      );
    }
    return updated.count;
  }
}
