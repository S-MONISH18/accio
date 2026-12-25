import { ConflictException, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DispatchOfferStatus, OrderStatus, UserRole } from '@prisma/client';
import { DispatchService } from '../../src/modules/dispatch/dispatch.service';

describe('DispatchService Offer Acceptance & Capacity Guards', () => {
  const riderUser = {
    userId: 'u-r1',
    email: 'r1@test.local',
    name: 'Rider 1',
    role: UserRole.rider,
    riderId: 'rider-1',
  };

  function makeService(scenario: {
    offerStatus?: DispatchOfferStatus;
    offerRiderId?: string;
    isExpired?: boolean;
    orderStatus?: OrderStatus;
    orderRiderId?: string | null;
    reserveSucceeds?: boolean;
    isOnline?: boolean;
    activeLoad?: number;
    capacity?: number;
  }) {
    const prisma: any = {
      dispatchOffer: {
        findUnique: jest.fn(async () => ({
          id: 'offer-1',
          orderId: 'order-1',
          riderId: scenario.offerRiderId ?? 'rider-1',
        })),
      },
      rider: {
        findUnique: jest.fn(async () => ({
          isOnline: scenario.isOnline ?? true,
          lastSeenAt: new Date(),
          capacity: scenario.capacity ?? 1,
          activeLoad: scenario.activeLoad ?? 1,
        })),
      },
      orderEvent: { create: jest.fn(async () => ({})) },
      $executeRaw: jest.fn(async () => 1),
      $queryRaw: jest
        .fn()
        // 1. SELECT order FOR UPDATE
        .mockResolvedValueOnce([
          {
            id: 'order-1',
            status: scenario.orderStatus ?? OrderStatus.READY,
            rider_id: scenario.orderRiderId ?? null,
          },
        ])
        // 2. SELECT offer FOR UPDATE
        .mockResolvedValueOnce([
          {
            id: 'offer-1',
            order_id: 'order-1',
            rider_id: scenario.offerRiderId ?? 'rider-1',
            status: scenario.offerStatus ?? DispatchOfferStatus.PENDING,
            expires_at: new Date(),
            is_expired: scenario.isExpired ?? false,
          },
        ])
        // 3. Conditional UPDATE riders (reserve capacity)
        .mockResolvedValueOnce(
          scenario.reserveSucceeds === false
            ? []
            : [{ id: 'rider-1', capacity: 2, active_load: 1 }],
        )
        // 4. INSERT rider_assignments
        .mockResolvedValueOnce([{ assigned_at: new Date() }]),
      $transaction: jest.fn(async (fn: any) => fn(prisma)),
    };

    const redis: any = {
      addRiderActiveOrder: jest.fn(),
      publishOrderEvent: jest.fn(),
    };
    const queue: any = { enqueueDispatchOrder: jest.fn() };
    const config = new ConfigService({
      dispatchRadiusKm: 5,
      dispatchOfferTimeoutSeconds: 30,
      riderOfflineAfterSeconds: 60,
    });

    return { service: new DispatchService(prisma, redis, queue, config), prisma, queue };
  }

  test('rejects expired offer with 409 and enqueues next dispatch', async () => {
    const { service, queue } = makeService({ isExpired: true });
    await expect(
      service.acceptOffer(riderUser, 'rider-1', 'offer-1'),
    ).rejects.toThrow(ConflictException);
    expect(queue.enqueueDispatchOrder).toHaveBeenCalledWith('order-1', 0, 0);
  });

  test('rejects acceptance when rider has no remaining capacity (409)', async () => {
    const { service } = makeService({ reserveSucceeds: false, isOnline: true });
    await expect(
      service.acceptOffer(riderUser, 'rider-1', 'offer-1'),
    ).rejects.toThrow(ConflictException);
  });

  test('rejects acceptance for another rider offer (403)', async () => {
    const { service } = makeService({ offerRiderId: 'rider-2' });
    await expect(
      service.acceptOffer(riderUser, 'rider-1', 'offer-1'),
    ).rejects.toThrow(ForbiddenException);
  });

  test('rejects acceptance when order is already assigned (409)', async () => {
    const { service } = makeService({ orderRiderId: 'rider-other' });
    await expect(
      service.acceptOffer(riderUser, 'rider-1', 'offer-1'),
    ).rejects.toThrow(ConflictException);
  });

  test('accepts valid offer and returns capacity reservation info', async () => {
    const { service } = makeService({});
    const res = await service.acceptOffer(riderUser, 'rider-1', 'offer-1');
    expect(res.accepted).toBe(true);
    expect(res.idempotent).toBe(false);
    expect(res.active_load).toBe(1);
    expect(res.capacity).toBe(2);
  });

  test('treats repeated acceptance by the winning rider as idempotent', async () => {
    const { service } = makeService({
      offerStatus: DispatchOfferStatus.ACCEPTED,
      orderRiderId: 'rider-1',
    });
    const res = await service.acceptOffer(riderUser, 'rider-1', 'offer-1');
    expect(res.accepted).toBe(true);
    expect(res.idempotent).toBe(true);
  });
});
