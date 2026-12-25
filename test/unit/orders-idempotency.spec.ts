import { BadRequestException, ConflictException } from '@nestjs/common';
import { OrderStatus, PaymentStatus, Prisma, UserRole } from '@prisma/client';
import { OrdersService } from '../../src/modules/orders/orders.service';

describe('OrdersService Idempotency & Server-Side Totals', () => {
  const user = {
    userId: 'user-1',
    email: 'c@test.local',
    name: 'Cust',
    role: UserRole.customer,
    customerId: 'cust-1',
  };

  function makeMocks() {
    const storedKeys = new Map<string, { requestHash: string; responseBody: unknown }>();
    const createdOrders: any[] = [];

    const prisma: any = {
      idempotencyKey: {
        findUnique: jest.fn(async ({ where }: any) => {
          return storedKeys.get(`${where.userId_key.userId}:${where.userId_key.key}`) ?? null;
        }),
        create: jest.fn(async ({ data }: any) => {
          storedKeys.set(`${data.userId}:${data.key}`, {
            requestHash: data.requestHash,
            responseBody: data.responseBody,
          });
          return data;
        }),
      },
      restaurant: {
        findUnique: jest.fn(async () => ({
          id: 'rest-1',
          name: 'Test Kitchen',
          latitude: 12.9716,
          longitude: 77.5946,
          menuItems: [],
        })),
      },
      $transaction: jest.fn(async (fn: any) => fn(prisma)),
      order: {
        create: jest.fn(async ({ data }: any) => {
          const order = {
            id: `order-${createdOrders.length + 1}`,
            status: OrderStatus.PLACED,
            total: data.total,
            customerId: data.customerId,
            restaurantId: data.restaurantId,
            riderId: null,
            deliveryLatitude: data.deliveryLatitude,
            deliveryLongitude: data.deliveryLongitude,
            paidAt: null,
            restaurantAcceptedAt: null,
            readyAt: null,
            assignedAt: null,
            pickedUpAt: null,
            deliveredAt: null,
            cancelledAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            items: data.items.create.map((i: any, idx: number) => ({
              id: `item-${idx}`,
              ...i,
            })),
            payment: {
              id: 'pay-1',
              status: PaymentStatus.PENDING,
              amount: data.payment.create.amount,
              providerReference: null,
            },
          };
          createdOrders.push(order);
          return order;
        }),
      },
    };

    const redis: any = { publishOrderEvent: jest.fn(), removeRiderActiveOrder: jest.fn() };
    const queue: any = { enqueueDispatchOrder: jest.fn() };
    return { service: new OrdersService(prisma, redis, queue), createdOrders };
  }

  test('requires Idempotency-Key header', async () => {
    const { service } = makeMocks();
    await expect(
      service.createOrder(
        user,
        {
          restaurant_id: 'rest-1',
          delivery_latitude: 12.97,
          delivery_longitude: 77.59,
          items: [{ name: 'Item', quantity: 1, unit_price: 100 }],
        },
        undefined,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  test('returns cached order on repeated identical key without duplicating', async () => {
    const { service, createdOrders } = makeMocks();
    const dto = {
      restaurant_id: 'rest-1',
      delivery_latitude: 12.97,
      delivery_longitude: 77.59,
      items: [{ name: 'Butter Chicken', quantity: 2, unit_price: 125 }],
    };

    const first: any = await service.createOrder(user, dto, 'key-123');
    const second: any = await service.createOrder(user, dto, 'key-123');

    expect(createdOrders).toHaveLength(1);
    expect(first.total).toBe(250);
    expect(second.id).toBe(first.id);
    expect(second.total).toBe(250);
  });

  test('rejects reuse of Idempotency-Key with different payload (409)', async () => {
    const { service } = makeMocks();
    await service.createOrder(
      user,
      {
        restaurant_id: 'rest-1',
        delivery_latitude: 12.97,
        delivery_longitude: 77.59,
        items: [{ name: 'Butter Chicken', quantity: 1, unit_price: 250 }],
      },
      'key-abc',
    );

    await expect(
      service.createOrder(
        user,
        {
          restaurant_id: 'rest-1',
          delivery_latitude: 12.97,
          delivery_longitude: 77.59,
          items: [{ name: 'Butter Chicken', quantity: 2, unit_price: 250 }],
        },
        'key-abc',
      ),
    ).rejects.toThrow(ConflictException);
  });
});
