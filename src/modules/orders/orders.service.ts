import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { OrderStatus, PaymentStatus, Prisma, UserRole } from '@prisma/client';
import * as crypto from 'crypto';
import { AuthUser } from '../../common/decorators/current-user.decorator';
import { sumOrderItems, toMoneyNumber } from '../../common/utils/decimal.util';
import { canTransitionOrderStatus } from '../../common/utils/state-machine.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { QueueService } from '../../infrastructure/queue/queue.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { CreateOrderDto, UpdateOrderStatusDto } from './dto/order.dto';

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly queue: QueueService,
  ) {}

  private canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((item) => this.canonicalize(item));
    }
    if (value !== null && typeof value === 'object') {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        sorted[key] = this.canonicalize((value as Record<string, unknown>)[key]);
      }
      return sorted;
    }
    return value;
  }

  private hashOrderRequest(payload: Record<string, unknown>): string {
    const canonical = JSON.stringify(this.canonicalize(payload));
    return crypto.createHash('sha256').update(canonical).digest('hex');
  }

  private formatOrderResponse(order: {
    id: string;
    status: OrderStatus;
    total: Prisma.Decimal;
    customerId: string;
    restaurantId: string;
    riderId: string | null;
    deliveryLatitude: number;
    deliveryLongitude: number;
    paidAt: Date | null;
    restaurantAcceptedAt: Date | null;
    readyAt: Date | null;
    assignedAt: Date | null;
    pickedUpAt: Date | null;
    deliveredAt: Date | null;
    cancelledAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
    items?: Array<{ id: string; name: string; quantity: number; unitPrice: Prisma.Decimal }>;
    payment?: { id: string; status: PaymentStatus; amount: Prisma.Decimal; providerReference: string | null } | null;
    restaurant?: { id: string; name: string; latitude: number; longitude: number } | null;
    rider?: { id: string; capacity: number; activeLoad: number; isOnline: boolean; lastSeenAt: Date | null } | null;
  }) {
    return {
      id: order.id,
      status: order.status,
      total: toMoneyNumber(order.total),
      customer_id: order.customerId,
      restaurant_id: order.restaurantId,
      rider_id: order.riderId,
      delivery_latitude: order.deliveryLatitude,
      delivery_longitude: order.deliveryLongitude,
      paid_at: order.paidAt,
      restaurant_accepted_at: order.restaurantAcceptedAt,
      ready_at: order.readyAt,
      assigned_at: order.assignedAt,
      picked_up_at: order.pickedUpAt,
      delivered_at: order.deliveredAt,
      cancelled_at: order.cancelledAt,
      created_at: order.createdAt,
      updated_at: order.updatedAt,
      ...(order.items
        ? {
            items: order.items.map((item) => ({
              id: item.id,
              name: item.name,
              quantity: item.quantity,
              unit_price: toMoneyNumber(item.unitPrice),
            })),
          }
        : {}),
      ...(order.payment
        ? {
            payment: {
              id: order.payment.id,
              status: order.payment.status,
              amount: toMoneyNumber(order.payment.amount),
              provider_reference: order.payment.providerReference,
            },
          }
        : {}),
      ...(order.restaurant ? { restaurant: order.restaurant } : {}),
      ...(order.rider
        ? {
            rider: {
              id: order.rider.id,
              capacity: order.rider.capacity,
              active_load: order.rider.activeLoad,
              is_online: order.rider.isOnline,
              last_seen_at: order.rider.lastSeenAt,
            },
          }
        : {}),
    };
  }

  async createOrder(
    user: AuthUser,
    dto: CreateOrderDto,
    idempotencyKey: string | undefined,
  ) {
    if (!idempotencyKey || idempotencyKey.trim().length === 0) {
      throw new BadRequestException({
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'Idempotency-Key header is required.',
      });
    }
    const key = idempotencyKey.trim();
    if (!user.customerId) {
      throw new ForbiddenException({
        code: 'CUSTOMER_PROFILE_REQUIRED',
        message: 'Only customers can create orders.',
      });
    }

    const deliveryLat = dto.delivery_latitude ?? dto.delivery_lat;
    const deliveryLng = dto.delivery_longitude ?? dto.delivery_lng;
    if (deliveryLat === undefined || deliveryLng === undefined) {
      throw new BadRequestException({
        code: 'DELIVERY_LOCATION_REQUIRED',
        message: 'delivery_latitude and delivery_longitude are required.',
      });
    }

    // Build canonical hash excluding any untrusted client total field.
    const requestHash = this.hashOrderRequest({
      restaurant_id: dto.restaurant_id,
      delivery_latitude: deliveryLat,
      delivery_longitude: deliveryLng,
      items: dto.items.map((item) => ({
        menu_item_id: item.menu_item_id ?? null,
        name: item.name ?? null,
        quantity: item.quantity,
        unit_price: item.unit_price ?? null,
      })),
    });

    // Fast path: check existing idempotency key before doing work.
    const existingKey = await this.prisma.idempotencyKey.findUnique({
      where: {
        userId_key: { userId: user.userId, key },
      },
    });
    if (existingKey) {
      if (existingKey.requestHash !== requestHash) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_CONFLICT',
          message: 'Idempotency-Key has already been used with a different payload.',
        });
      }
      return existingKey.responseBody;
    }

    const restaurant = await this.prisma.restaurant.findUnique({
      where: { id: dto.restaurant_id },
      include: { menuItems: true },
    });
    if (!restaurant) {
      throw new NotFoundException({
        code: 'RESTAURANT_NOT_FOUND',
        message: 'Restaurant not found.',
      });
    }

    const menuById = new Map(restaurant.menuItems.map((m) => [m.id, m]));
    const resolvedItems: Array<{
      name: string;
      quantity: number;
      unitPrice: Prisma.Decimal;
    }> = [];

    for (const item of dto.items) {
      if (item.menu_item_id) {
        const menuItem = menuById.get(item.menu_item_id);
        if (!menuItem || !menuItem.available) {
          throw new BadRequestException({
            code: 'INVALID_MENU_ITEM',
            message: `Menu item ${item.menu_item_id} is not available at this restaurant.`,
          });
        }
        resolvedItems.push({
          name: menuItem.name,
          quantity: item.quantity,
          unitPrice: new Prisma.Decimal(menuItem.unitPrice).toDecimalPlaces(2),
        });
      } else {
        if (!item.name || item.unit_price === undefined) {
          throw new BadRequestException({
            code: 'INVALID_ORDER_ITEM',
            message:
              'Each item must specify either menu_item_id or both name and unit_price.',
          });
        }
        if (item.unit_price < 0) {
          throw new BadRequestException({
            code: 'INVALID_UNIT_PRICE',
            message: 'Item unit_price must be non-negative.',
          });
        }
        resolvedItems.push({
          name: item.name.trim(),
          quantity: item.quantity,
          unitPrice: new Prisma.Decimal(item.unit_price).toDecimalPlaces(2),
        });
      }
    }

    // Server-side authoritative total calculation.
    const computedTotal = sumOrderItems(resolvedItems);

    try {
      const responseBody = await this.prisma.$transaction(async (tx) => {
        const order = await tx.order.create({
          data: {
            customerId: user.customerId!,
            restaurantId: restaurant.id,
            status: OrderStatus.PLACED,
            total: computedTotal,
            deliveryLatitude: deliveryLat,
            deliveryLongitude: deliveryLng,
            items: {
              create: resolvedItems.map((ri) => ({
                name: ri.name,
                quantity: ri.quantity,
                unitPrice: ri.unitPrice,
              })),
            },
            payment: {
              create: {
                amount: computedTotal,
                status: PaymentStatus.PENDING,
              },
            },
            events: {
              create: {
                eventType: 'ORDER_PLACED',
                payload: {
                  total: toMoneyNumber(computedTotal),
                  item_count: resolvedItems.length,
                },
              },
            },
          },
          include: {
            items: true,
            payment: true,
            restaurant: {
              select: { id: true, name: true, latitude: true, longitude: true },
            },
          },
        });

        const formatted = this.formatOrderResponse(order);

        await tx.idempotencyKey.create({
          data: {
            key,
            userId: user.userId,
            requestHash,
            responseBody: formatted as unknown as Prisma.InputJsonValue,
          },
        });

        return formatted;
      });

      return responseBody;
    } catch (err) {
      // Handle concurrent duplicate POSTs racing on the same (user_id, key).
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const existing = await this.prisma.idempotencyKey.findUnique({
          where: { userId_key: { userId: user.userId, key } },
        });
        if (existing) {
          if (existing.requestHash !== requestHash) {
            throw new ConflictException({
              code: 'IDEMPOTENCY_KEY_CONFLICT',
              message:
                'Idempotency-Key has already been used with a different payload.',
            });
          }
          return existing.responseBody;
        }
      }
      throw err;
    }
  }

  async getOrderById(user: AuthUser, orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        payment: true,
        restaurant: {
          select: { id: true, name: true, latitude: true, longitude: true },
        },
        rider: {
          select: {
            id: true,
            capacity: true,
            activeLoad: true,
            isOnline: true,
            lastSeenAt: true,
          },
        },
        events: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            eventType: true,
            payload: true,
            createdAt: true,
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found.',
      });
    }

    this.assertOrderReadAccess(user, order);

    return {
      ...this.formatOrderResponse(order),
      events: order.events.map((e) => ({
        id: e.id,
        event_type: e.eventType,
        payload: e.payload,
        created_at: e.createdAt,
      })),
    };
  }

  async listOrders(user: AuthUser) {
    const where: Prisma.OrderWhereInput =
      user.role === UserRole.admin
        ? {}
        : user.role === UserRole.customer
          ? { customerId: user.customerId }
          : user.role === UserRole.restaurant
            ? { restaurantId: user.restaurantId }
            : { riderId: user.riderId };

    const orders = await this.prisma.order.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        items: true,
        payment: true,
        restaurant: {
          select: { id: true, name: true, latitude: true, longitude: true },
        },
        rider: {
          select: {
            id: true,
            capacity: true,
            activeLoad: true,
            isOnline: true,
            lastSeenAt: true,
          },
        },
      },
    });

    return { orders: orders.map((o) => this.formatOrderResponse(o)) };
  }

  async listRestaurants() {
    const restaurants = await this.prisma.restaurant.findMany({
      include: { menuItems: { where: { available: true } } },
    });
    return {
      restaurants: restaurants.map((r) => ({
        id: r.id,
        name: r.name,
        latitude: r.latitude,
        longitude: r.longitude,
        menu_items: r.menuItems.map((m) => ({
          id: m.id,
          name: m.name,
          unit_price: toMoneyNumber(m.unitPrice),
        })),
      })),
    };
  }

  /**
   * Explicitly records restaurant acceptance independently from payment.
   * If payment has already succeeded, transitions order PLACED -> ACCEPTED.
   * Otherwise keeps order in PLACED until payment.succeeded webhook arrives.
   */
  async recordRestaurantAcceptance(user: AuthUser, orderId: string) {
    const result = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{
          id: string;
          status: OrderStatus;
          restaurant_id: string;
          paid_at: Date | null;
          restaurant_accepted_at: Date | null;
        }>
      >`
        SELECT id, status, restaurant_id, paid_at, restaurant_accepted_at
        FROM orders
        WHERE id = ${orderId}::uuid
        FOR UPDATE
      `;
      if (rows.length === 0) {
        throw new NotFoundException({
          code: 'ORDER_NOT_FOUND',
          message: 'Order not found.',
        });
      }
      const order = rows[0];
      if (user.role === UserRole.restaurant && order.restaurant_id !== user.restaurantId) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You do not manage this order.',
        });
      }
      if (order.status !== OrderStatus.PLACED) {
        throw new ConflictException({
          code: 'ILLEGAL_STATE_TRANSITION',
          message: `Cannot record restaurant acceptance when order status is ${order.status}.`,
        });
      }

      const now = new Date();
      const shouldAccept = order.paid_at !== null;
      const newStatus = shouldAccept ? OrderStatus.ACCEPTED : OrderStatus.PLACED;

      const updated = await tx.order.update({
        where: { id: orderId },
        data: {
          restaurantAcceptedAt: order.restaurant_accepted_at ?? now,
          status: newStatus,
        },
        include: { items: true, payment: true },
      });

      if (!order.restaurant_accepted_at) {
        await tx.orderEvent.create({
          data: {
            orderId,
            eventType: 'RESTAURANT_ACCEPTED',
            payload: { actor_role: user.role, actor_id: user.userId },
          },
        });
      }

      if (shouldAccept) {
        await tx.orderEvent.create({
          data: {
            orderId,
            eventType: 'ORDER_ACCEPTED',
            payload: { trigger: 'restaurant_acceptance', actor_id: user.userId },
          },
        });
      }

      return { updated, transitioned: shouldAccept };
    });

    if (result.transitioned) {
      await this.redis.publishOrderEvent(orderId, 'order.status', {
        order_id: orderId,
        status: OrderStatus.ACCEPTED,
      });
    }

    return this.formatOrderResponse(result.updated);
  }

  async updateOrderStatus(
    user: AuthUser,
    orderId: string,
    dto: UpdateOrderStatusDto,
  ) {
    const targetStatus = dto.status;

    const txResult = await this.prisma.$transaction(async (tx) => {
      // Lock order row for serializing concurrent transitions and assignments.
      const rows = await tx.$queryRaw<
        Array<{
          id: string;
          status: OrderStatus;
          customer_id: string;
          restaurant_id: string;
          rider_id: string | null;
          paid_at: Date | null;
          restaurant_accepted_at: Date | null;
        }>
      >`
        SELECT id, status, customer_id, restaurant_id, rider_id, paid_at, restaurant_accepted_at
        FROM orders
        WHERE id = ${orderId}::uuid
        FOR UPDATE
      `;

      if (rows.length === 0) {
        throw new NotFoundException({
          code: 'ORDER_NOT_FOUND',
          message: 'Order not found.',
        });
      }

      const order = rows[0];

      // Authorization checks per role and target status.
      this.assertStatusTransitionPermission(user, order, targetStatus);

      // Idempotent no-op if already in targetStatus is NOT allowed per spec?
      // Spec says: "Reject illegal transitions with HTTP 409."
      if (!canTransitionOrderStatus(order.status, targetStatus)) {
        throw new ConflictException({
          code: 'ILLEGAL_STATE_TRANSITION',
          message: `Cannot transition order from ${order.status} to ${targetStatus}.`,
        });
      }

      const now = new Date();
      const updateData: Prisma.OrderUpdateInput = { status: targetStatus };

      if (targetStatus === OrderStatus.ACCEPTED) {
        if (!order.paid_at) {
          throw new ConflictException({
            code: 'PAYMENT_REQUIRED',
            message: 'Order cannot become ACCEPTED before successful payment.',
          });
        }
        updateData.restaurantAcceptedAt = order.restaurant_accepted_at ?? now;
      } else if (targetStatus === OrderStatus.READY) {
        updateData.readyAt = now;
      } else if (targetStatus === OrderStatus.PICKED_UP) {
        if (!order.rider_id) {
          throw new ConflictException({
            code: 'RIDER_NOT_ASSIGNED',
            message: 'Order cannot be picked up before a rider is assigned.',
          });
        }
        updateData.pickedUpAt = now;
      } else if (targetStatus === OrderStatus.DELIVERED) {
        if (!order.rider_id) {
          throw new ConflictException({
            code: 'RIDER_NOT_ASSIGNED',
            message: 'Order cannot be delivered without an assigned rider.',
          });
        }
        updateData.deliveredAt = now;
      } else if (targetStatus === OrderStatus.CANCELLED) {
        updateData.cancelledAt = now;
      }

      let releasedRiderId: string | null = null;

      // Release rider capacity EXACTLY ONCE when transitioning to DELIVERED or CANCELLED.
      if (
        targetStatus === OrderStatus.DELIVERED ||
        targetStatus === OrderStatus.CANCELLED
      ) {
        const released = await tx.$queryRaw<Array<{ rider_id: string }>>`
          UPDATE rider_assignments
          SET status = 'RELEASED', released_at = NOW()
          WHERE order_id = ${orderId}::uuid
            AND status = 'ACTIVE'
          RETURNING rider_id
        `;

        if (released.length > 0) {
          releasedRiderId = released[0].rider_id;
          await tx.$executeRaw`
            UPDATE riders
            SET active_load = GREATEST(active_load - 1, 0)
            WHERE id = ${releasedRiderId}::uuid
          `;
        }

        // Cancel any lingering pending dispatch offers on order cancellation.
        if (targetStatus === OrderStatus.CANCELLED) {
          await tx.dispatchOffer.updateMany({
            where: { orderId, status: 'PENDING' },
            data: { status: 'CANCELLED' },
          });
        }
      }

      const updated = await tx.order.update({
        where: { id: orderId },
        data: updateData,
        include: {
          items: true,
          payment: true,
          rider: {
            select: {
              id: true,
              capacity: true,
              activeLoad: true,
              isOnline: true,
              lastSeenAt: true,
            },
          },
        },
      });

      if (targetStatus === OrderStatus.ACCEPTED && !order.restaurant_accepted_at) {
        await tx.orderEvent.create({
          data: {
            orderId,
            eventType: 'RESTAURANT_ACCEPTED',
            payload: { actor_role: user.role, actor_id: user.userId },
          },
        });
      }

      await tx.orderEvent.create({
        data: {
          orderId,
          eventType: `ORDER_${targetStatus}`,
          payload: {
            from: order.status,
            to: targetStatus,
            actor_role: user.role,
            actor_id: user.userId,
            ...(dto.reason ? { reason: dto.reason } : {}),
            ...(releasedRiderId ? { released_rider_id: releasedRiderId } : {}),
          },
        },
      });

      return { updated, releasedRiderId };
    });

    // Side effects strictly AFTER database commit.
    if (txResult.releasedRiderId) {
      await this.redis.removeRiderActiveOrder(txResult.releasedRiderId, orderId);
    }

    await this.redis.publishOrderEvent(orderId, 'order.status', {
      order_id: orderId,
      status: targetStatus,
      rider_id: txResult.updated.riderId,
    });

    if (targetStatus === OrderStatus.DELIVERED) {
      await this.redis.publishOrderEvent(orderId, 'order.delivered', {
        order_id: orderId,
        status: targetStatus,
        delivered_at: txResult.updated.deliveredAt,
      });
    }

    // Trigger ASYNCHRONOUS dispatch via BullMQ when order transitions to READY.
    if (targetStatus === OrderStatus.READY) {
      await this.queue.enqueueDispatchOrder(orderId, 0, 0);
    }

    return this.formatOrderResponse(txResult.updated);
  }

  private assertOrderReadAccess(
    user: AuthUser,
    order: { customerId: string; restaurantId: string; riderId: string | null },
  ): void {
    if (user.role === UserRole.admin) return;
    if (user.role === UserRole.customer && order.customerId === user.customerId) {
      return;
    }
    if (
      user.role === UserRole.restaurant &&
      order.restaurantId === user.restaurantId
    ) {
      return;
    }
    if (user.role === UserRole.rider && order.riderId === user.riderId) {
      return;
    }
    throw new ForbiddenException({
      code: 'FORBIDDEN',
      message: 'You do not have access to this order.',
    });
  }

  private assertStatusTransitionPermission(
    user: AuthUser,
    order: {
      restaurant_id: string;
      rider_id: string | null;
    },
    targetStatus: OrderStatus,
  ): void {
    if (user.role === UserRole.admin) {
      return;
    }

    if (user.role === UserRole.restaurant) {
      if (order.restaurant_id !== user.restaurantId) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You do not manage this restaurant order.',
        });
      }
      if (
        targetStatus === OrderStatus.PICKED_UP ||
        targetStatus === OrderStatus.DELIVERED
      ) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'Only the assigned rider can mark an order picked up or delivered.',
        });
      }
      return;
    }

    if (user.role === UserRole.rider) {
      if (
        targetStatus !== OrderStatus.PICKED_UP &&
        targetStatus !== OrderStatus.DELIVERED
      ) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'Riders can only update orders to PICKED_UP or DELIVERED.',
        });
      }
      if (!order.rider_id || order.rider_id !== user.riderId) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'Only the assigned rider can update this order.',
        });
      }
      return;
    }

    throw new ForbiddenException({
      code: 'FORBIDDEN',
      message: 'You do not have permission to update order status.',
    });
  }
}
