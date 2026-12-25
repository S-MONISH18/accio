import { ConfigService } from '@nestjs/config';
import { OrderStatus, PaymentStatus, Prisma, UserRole } from '@prisma/client';
import { SupportService } from '../../src/modules/support/support.service';

describe('SupportService Grounded AI Support & Delay Classification', () => {
  const customerUser = {
    userId: 'u-c1',
    email: 'c1@test.local',
    name: 'Cust',
    role: UserRole.customer,
    customerId: 'cust-1',
  };

  function makeService(orderData: any, events: any[] = [], riderLoc: any = null) {
    const prisma: any = {
      order: {
        findUnique: jest.fn(async () => ({
          id: 'order-1',
          customerId: 'cust-1',
          status: OrderStatus.PLACED,
          total: new Prisma.Decimal('250.00'),
          deliveryLatitude: 12.9784,
          deliveryLongitude: 77.6408,
          riderId: null,
          paidAt: null,
          restaurantAcceptedAt: null,
          readyAt: null,
          assignedAt: null,
          pickedUpAt: null,
          deliveredAt: null,
          cancelledAt: null,
          createdAt: new Date(Date.now() - 10 * 60_000),
          payment: { status: PaymentStatus.PENDING },
          restaurant: {
            id: 'rest-1',
            name: 'Spice Garden',
            latitude: 12.9716,
            longitude: 77.5946,
          },
          rider: null,
          ...orderData,
        })),
      },
      orderEvent: {
        findMany: jest.fn(async () => events),
      },
    };
    const redis: any = {
      getRiderLocation: jest.fn(async () => riderLoc),
    };
    const config = new ConfigService({
      riderOfflineAfterSeconds: 60,
      riderAvgSpeedKmh: 25,
      openaiApiKey: '',
    });

    return new SupportService(prisma, redis, config);
  }

  test('never fabricates rider location or ETA when unassigned', async () => {
    const service = makeService({ status: OrderStatus.PLACED, riderId: null });
    const res = await service.ask(customerUser, 'order-1', 'Where is my order?');

    expect(res.grounded).toBe(true);
    expect(res.data.status).toBe(OrderStatus.PLACED);
    expect(res.data.rider_location.available).toBe(false);
    expect(res.data.eta.available).toBe(false);
    expect(res.answer.toLowerCase()).toContain('unavailable');
    expect(res.delay_reason).toBe('PAYMENT_DELAY');
  });

  test('classifies RIDER_ASSIGNMENT_DELAY when READY with expired offers', async () => {
    const service = makeService(
      {
        status: OrderStatus.READY,
        riderId: null,
        paidAt: new Date(Date.now() - 15 * 60_000),
        restaurantAcceptedAt: new Date(Date.now() - 14 * 60_000),
        readyAt: new Date(Date.now() - 5 * 60_000),
        payment: { status: PaymentStatus.SUCCEEDED },
      },
      [{ eventType: 'DISPATCH_OFFER_EXPIRED', payload: {}, createdAt: new Date() }],
    );

    const res = await service.ask(customerUser, 'order-1', 'Why is my order late?');
    expect(res.delay_reason).toBe('RIDER_ASSIGNMENT_DELAY');
    expect(res.delay_details.is_delayed).toBe(true);
  });

  test('computes real ETA when rider is assigned with fresh Redis coordinates', async () => {
    const service = makeService(
      {
        status: OrderStatus.PICKED_UP,
        riderId: 'rider-1',
        paidAt: new Date(Date.now() - 25 * 60_000),
        pickedUpAt: new Date(Date.now() - 5 * 60_000),
        payment: { status: PaymentStatus.SUCCEEDED },
        rider: { id: 'rider-1', isOnline: true, lastSeenAt: new Date(), user: { name: 'Ravi' } },
      },
      [],
      {
        lat: 12.9716,
        lng: 77.5946,
        speed: 25,
        heading: 90,
        updatedAt: new Date().toISOString(),
        lastSeenMs: Date.now() - 2000,
      },
    );

    const res = await service.ask(customerUser, 'order-1', 'Where is my order?');
    expect(res.data.rider_location.available).toBe(true);
    expect(res.data.eta.available).toBe(true);
    expect(res.data.eta.eta_minutes).toBeGreaterThan(0);
    expect(res.answer).toContain('12.9716');
  });

  test('classifies TRAFFIC_DELAY when picked up rider moves slowly over 10 min', async () => {
    const service = makeService(
      {
        status: OrderStatus.PICKED_UP,
        riderId: 'rider-1',
        pickedUpAt: new Date(Date.now() - 15 * 60_000),
        rider: { id: 'rider-1', isOnline: true, lastSeenAt: new Date(), user: { name: 'Ravi' } },
      },
      [],
      {
        lat: 12.972,
        lng: 77.6,
        speed: 6,
        heading: 90,
        updatedAt: new Date().toISOString(),
        lastSeenMs: Date.now() - 2000,
      },
    );

    const delay = await service.classify_delay_reason('order-1');
    expect(delay.category).toBe('TRAFFIC_DELAY');
    expect(delay.is_delayed).toBe(true);
  });
});
