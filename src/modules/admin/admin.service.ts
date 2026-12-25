import { Injectable } from '@nestjs/common';
import { DispatchOfferStatus, OrderStatus } from '@prisma/client';
import { toMoneyNumber } from '../../common/utils/decimal.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { QueueService } from '../../infrastructure/queue/queue.service';
import { DelayCategory, SupportService } from '../support/support.service';

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly supportService: SupportService,
  ) {}

  async listOrders(status?: OrderStatus, limit = 50, offset = 0) {
    const where = status ? { status } : {};
    const [total, orders] = await Promise.all([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: Math.min(200, limit),
        skip: Math.max(0, offset),
        include: {
          payment: { select: { status: true, amount: true } },
          restaurant: { select: { id: true, name: true } },
          rider: { select: { id: true, isOnline: true, capacity: true, activeLoad: true } },
        },
      }),
    ]);

    return {
      total,
      orders: orders.map((o) => ({
        id: o.id,
        status: o.status,
        total: toMoneyNumber(o.total),
        customer_id: o.customerId,
        restaurant: o.restaurant,
        rider: o.rider,
        payment_status: o.payment?.status ?? null,
        created_at: o.createdAt,
        updated_at: o.updatedAt,
      })),
    };
  }

  async listRiders(onlineOnly = false, limit = 100, offset = 0) {
    const where = onlineOnly ? { isOnline: true } : {};
    const [total, riders] = await Promise.all([
      this.prisma.rider.count({ where }),
      this.prisma.rider.findMany({
        where,
        take: Math.min(500, limit),
        skip: Math.max(0, offset),
        include: { user: { select: { name: true, email: true } } },
        orderBy: { lastSeenAt: 'desc' },
      }),
    ]);

    return {
      total,
      riders: riders.map((r) => ({
        id: r.id,
        name: r.user.name,
        email: r.user.email,
        capacity: r.capacity,
        active_load: r.activeLoad,
        available_capacity: r.capacity - r.activeLoad,
        is_online: r.isOnline,
        last_seen_at: r.lastSeenAt,
      })),
    };
  }

  async getDispatchStats() {
    const [
      ordersByStatus,
      offersByStatus,
      activeAssignments,
      onlineRiders,
      totalRiders,
      queueStats,
      avgAssignResult,
    ] = await Promise.all([
      this.prisma.order.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
      this.prisma.dispatchOffer.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
      this.prisma.riderAssignment.count({ where: { status: 'ACTIVE' } }),
      this.prisma.rider.count({ where: { isOnline: true } }),
      this.prisma.rider.count(),
      this.queue.getQueueStats(),
      this.prisma.$queryRaw<Array<{ avg_seconds: number | null }>>`
        SELECT AVG(EXTRACT(EPOCH FROM (assigned_at - ready_at)))::float AS avg_seconds
        FROM orders
        WHERE ready_at IS NOT NULL AND assigned_at IS NOT NULL
      `,
    ]);

    const statusCounts: Record<string, number> = {};
    for (const row of ordersByStatus) {
      statusCounts[row.status] = row._count._all;
    }

    const offerCounts: Record<string, number> = {
      [DispatchOfferStatus.PENDING]: 0,
      [DispatchOfferStatus.ACCEPTED]: 0,
      [DispatchOfferStatus.REJECTED]: 0,
      [DispatchOfferStatus.EXPIRED]: 0,
      [DispatchOfferStatus.CANCELLED]: 0,
    };
    for (const row of offersByStatus) {
      offerCounts[row.status] = row._count._all;
    }

    return {
      orders_by_status: statusCounts,
      offers_by_status: offerCounts,
      active_assignments: activeAssignments,
      riders: {
        total: totalRiders,
        online: onlineRiders,
      },
      avg_ready_to_assigned_seconds: avgAssignResult[0]?.avg_seconds
        ? Math.round(avgAssignResult[0].avg_seconds * 100) / 100
        : null,
      queue: queueStats,
    };
  }

  async getDelayAnalytics() {
    const activeOrders = await this.prisma.order.findMany({
      where: {
        status: {
          in: [
            OrderStatus.PLACED,
            OrderStatus.ACCEPTED,
            OrderStatus.READY,
            OrderStatus.PICKED_UP,
          ],
        },
      },
      take: 200,
      select: { id: true },
    });

    const breakdown: Record<DelayCategory, number> = {
      PAYMENT_DELAY: 0,
      RESTAURANT_ACCEPTANCE_DELAY: 0,
      FOOD_PREPARATION_DELAY: 0,
      RIDER_ASSIGNMENT_DELAY: 0,
      RIDER_TRAVEL_DELAY: 0,
      TRAFFIC_DELAY: 0,
      UNKNOWN: 0,
    };

    const delayedOrders: Array<{ order_id: string; category: DelayCategory; reason: string }> = [];

    for (const o of activeOrders) {
      const classification = await this.supportService.classify_delay_reason(o.id);
      breakdown[classification.category] += 1;
      if (classification.is_delayed) {
        delayedOrders.push({
          order_id: o.id,
          category: classification.category,
          reason: classification.reason,
        });
      }
    }

    return {
      inspected_active_orders: activeOrders.length,
      delayed_count: delayedOrders.length,
      breakdown,
      delayed_orders: delayedOrders.slice(0, 50),
    };
  }
}
