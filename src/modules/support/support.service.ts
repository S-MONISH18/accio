import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, UserRole } from '@prisma/client';
import { AuthUser } from '../../common/decorators/current-user.decorator';
import { toMoneyNumber } from '../../common/utils/decimal.util';
import { calculateEta } from '../../common/utils/geo.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';

export type DelayCategory =
  | 'PAYMENT_DELAY'
  | 'RESTAURANT_ACCEPTANCE_DELAY'
  | 'FOOD_PREPARATION_DELAY'
  | 'RIDER_ASSIGNMENT_DELAY'
  | 'RIDER_TRAVEL_DELAY'
  | 'TRAFFIC_DELAY'
  | 'UNKNOWN';

export interface DelayClassification {
  category: DelayCategory;
  is_delayed: boolean;
  reason: string;
  evidence: Record<string, unknown>;
}

@Injectable()
export class SupportService {
  private readonly logger = new Logger(SupportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly configService: ConfigService,
  ) {}

  private get offlineAfterSeconds(): number {
    return this.configService.get<number>('riderOfflineAfterSeconds') ?? 60;
  }

  private get avgSpeedKmh(): number {
    return this.configService.get<number>('riderAvgSpeedKmh') ?? 25;
  }

  private async assertOrderOwnership(user: AuthUser, orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, customerId: true },
    });
    if (!order) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found.',
      });
    }
    if (
      user.role !== UserRole.admin &&
      (user.role !== UserRole.customer || order.customerId !== user.customerId)
    ) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You can only ask support about your own orders.',
      });
    }
  }

  // Tool 1: get_order_status
  async get_order_status(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        payment: true,
        restaurant: {
          select: { id: true, name: true, latitude: true, longitude: true },
        },
        rider: {
          select: {
            id: true,
            isOnline: true,
            lastSeenAt: true,
            user: { select: { name: true } },
          },
        },
      },
    });
    if (!order) return null;

    return {
      order_id: order.id,
      status: order.status,
      total: toMoneyNumber(order.total),
      payment_status: order.payment?.status ?? 'UNKNOWN',
      restaurant_name: order.restaurant.name,
      restaurant_lat: order.restaurant.latitude,
      restaurant_lng: order.restaurant.longitude,
      delivery_lat: order.deliveryLatitude,
      delivery_lng: order.deliveryLongitude,
      rider_assigned: order.riderId !== null,
      rider_id: order.riderId,
      rider_name: order.rider?.user.name ?? null,
      rider_online: order.rider?.isOnline ?? null,
      paid_at: order.paidAt?.toISOString() ?? null,
      restaurant_accepted_at: order.restaurantAcceptedAt?.toISOString() ?? null,
      ready_at: order.readyAt?.toISOString() ?? null,
      assigned_at: order.assignedAt?.toISOString() ?? null,
      picked_up_at: order.pickedUpAt?.toISOString() ?? null,
      delivered_at: order.deliveredAt?.toISOString() ?? null,
      cancelled_at: order.cancelledAt?.toISOString() ?? null,
      created_at: order.createdAt.toISOString(),
    };
  }

  // Tool 2: get_rider_location
  async get_rider_location(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { riderId: true },
    });
    if (!order || !order.riderId) {
      return {
        available: false,
        rider_id: null,
        reason: 'No rider is currently assigned to this order.',
      };
    }

    const loc = await this.redis.getRiderLocation(order.riderId);
    if (!loc) {
      return {
        available: false,
        rider_id: order.riderId,
        reason: 'Rider location is currently unavailable.',
      };
    }

    const ageSeconds = Math.max(0, Math.round((Date.now() - loc.lastSeenMs) / 1000));
    const isStale = ageSeconds > this.offlineAfterSeconds;

    return {
      available: !isStale,
      stale: isStale,
      rider_id: order.riderId,
      lat: loc.lat,
      lng: loc.lng,
      speed_kmh: loc.speed,
      heading: loc.heading,
      updated_at: loc.updatedAt,
      age_seconds: ageSeconds,
      reason: isStale
        ? `Last location update was ${ageSeconds} seconds ago (stale).`
        : null,
    };
  }

  // Tool 3: calculate_order_eta
  async calculate_order_eta(orderId: string) {
    const statusData = await this.get_order_status(orderId);
    if (!statusData) {
      return { available: false, eta_minutes: null, reason: 'Order not found.' };
    }
    if (statusData.status === OrderStatus.DELIVERED) {
      return {
        available: true,
        eta_minutes: 0,
        distance_km: 0,
        reason: 'Order has already been delivered.',
      };
    }
    if (statusData.status === OrderStatus.CANCELLED) {
      return {
        available: false,
        eta_minutes: null,
        reason: 'Order has been cancelled.',
      };
    }
    if (!statusData.rider_assigned) {
      return {
        available: false,
        eta_minutes: null,
        reason: 'ETA is unavailable until a rider is assigned.',
      };
    }

    const loc = await this.get_rider_location(orderId);
    if (!loc.available || loc.lat === undefined || loc.lng === undefined) {
      return {
        available: false,
        eta_minutes: null,
        reason: loc.reason ?? 'Rider location is unavailable.',
      };
    }

    const dest =
      statusData.status === OrderStatus.PICKED_UP
        ? { lat: statusData.delivery_lat, lng: statusData.delivery_lng }
        : { lat: statusData.restaurant_lat, lng: statusData.restaurant_lng };

    const eta = calculateEta(
      { lat: loc.lat, lng: loc.lng },
      dest,
      loc.speed_kmh && loc.speed_kmh > 5 ? loc.speed_kmh : this.avgSpeedKmh,
      false,
    );

    return {
      available: eta.available,
      leg:
        statusData.status === OrderStatus.PICKED_UP
          ? 'to_customer'
          : 'to_restaurant',
      eta_minutes: eta.etaMinutes,
      eta_seconds: eta.etaSeconds,
      distance_km: eta.distanceKm,
      reason: eta.reason ?? null,
    };
  }

  // Tool 4: get_order_timeline
  async get_order_timeline(orderId: string) {
    const events = await this.prisma.orderEvent.findMany({
      where: { orderId },
      orderBy: { createdAt: 'asc' },
      select: {
        eventType: true,
        payload: true,
        createdAt: true,
      },
    });
    return events.map((e) => ({
      event_type: e.eventType,
      payload: e.payload,
      created_at: e.createdAt.toISOString(),
    }));
  }

  // Tool 5: classify_delay_reason
  async classify_delay_reason(orderId: string): Promise<DelayClassification> {
    const [status, timeline, riderLoc] = await Promise.all([
      this.get_order_status(orderId),
      this.get_order_timeline(orderId),
      this.get_rider_location(orderId),
    ]);

    if (!status) {
      return {
        category: 'UNKNOWN',
        is_delayed: false,
        reason: 'Order record was not found.',
        evidence: {},
      };
    }

    const nowMs = Date.now();
    const createdMs = new Date(status.created_at).getTime();
    const paidMs = status.paid_at ? new Date(status.paid_at).getTime() : null;
    const acceptedMs = status.restaurant_accepted_at
      ? new Date(status.restaurant_accepted_at).getTime()
      : null;
    const readyMs = status.ready_at ? new Date(status.ready_at).getTime() : null;
    const assignedMs = status.assigned_at
      ? new Date(status.assigned_at).getTime()
      : null;
    const pickedUpMs = status.picked_up_at
      ? new Date(status.picked_up_at).getTime()
      : null;

    const expiredOffers = timeline.filter(
      (e) => e.event_type === 'DISPATCH_OFFER_EXPIRED',
    ).length;
    const rejectedOffers = timeline.filter(
      (e) => e.event_type === 'DISPATCH_OFFER_REJECTED',
    ).length;
    const noRiderEvents = timeline.filter(
      (e) => e.event_type === 'NO_RIDER_AVAILABLE',
    ).length;

    const minsBetween = (a: number, b: number) =>
      Math.round(((b - a) / 60_000) * 10) / 10;

    // Active status checks based on current stage
    if (status.status === OrderStatus.PLACED) {
      if (!paidMs) {
        const waitMin = minsBetween(createdMs, nowMs);
        return {
          category: 'PAYMENT_DELAY',
          is_delayed: waitMin >= 3,
          reason: `Payment has not completed yet (${waitMin} min since order placement).`,
          evidence: { payment_status: status.payment_status, waiting_minutes: waitMin },
        };
      }
      const waitMin = minsBetween(paidMs, nowMs);
      return {
        category: 'RESTAURANT_ACCEPTANCE_DELAY',
        is_delayed: waitMin >= 5,
        reason: `Payment succeeded, waiting for the restaurant to accept (${waitMin} min).`,
        evidence: { waiting_minutes: waitMin },
      };
    }

    if (status.status === OrderStatus.ACCEPTED) {
      const waitMin = minsBetween(acceptedMs ?? paidMs ?? createdMs, nowMs);
      return {
        category: 'FOOD_PREPARATION_DELAY',
        is_delayed: waitMin >= 20,
        reason: `The restaurant is preparing your order (${waitMin} min since acceptance).`,
        evidence: { prep_minutes: waitMin },
      };
    }

    if (status.status === OrderStatus.READY) {
      if (!status.rider_assigned) {
        const waitMin = minsBetween(readyMs ?? nowMs, nowMs);
        return {
          category: 'RIDER_ASSIGNMENT_DELAY',
          is_delayed: waitMin >= 3 || expiredOffers > 0 || noRiderEvents > 0,
          reason:
            noRiderEvents > 0
              ? `Order is ready, waiting for an eligible rider (${noRiderEvents} dispatch retries, ${expiredOffers} expired offers, ${rejectedOffers} rejected offers).`
              : `Order is ready and dispatch is searching for a nearby rider (${waitMin} min waiting).`,
          evidence: {
            waiting_minutes: waitMin,
            expired_offers: expiredOffers,
            rejected_offers: rejectedOffers,
            no_rider_events: noRiderEvents,
          },
        };
      }
      const waitMin = minsBetween(assignedMs ?? readyMs ?? nowMs, nowMs);
      return {
        category: 'RIDER_TRAVEL_DELAY',
        is_delayed: waitMin >= 10,
        reason: `A rider is assigned and heading to pick up the order (${waitMin} min since assignment).`,
        evidence: { minutes_since_assignment: waitMin, rider_online: status.rider_online },
      };
    }

    if (status.status === OrderStatus.PICKED_UP) {
      const travelMin = minsBetween(pickedUpMs ?? nowMs, nowMs);
      if (
        riderLoc.available &&
        riderLoc.speed_kmh !== null &&
        riderLoc.speed_kmh !== undefined &&
        riderLoc.speed_kmh < 10 &&
        travelMin >= 10
      ) {
        return {
          category: 'TRAFFIC_DELAY',
          is_delayed: true,
          reason: `Rider is moving slowly (${riderLoc.speed_kmh} km/h) ${travelMin} min after pickup, likely due to traffic.`,
          evidence: { travel_minutes: travelMin, speed_kmh: riderLoc.speed_kmh },
        };
      }
      return {
        category: 'RIDER_TRAVEL_DELAY',
        is_delayed: travelMin >= 25,
        reason: `Order is out for delivery (${travelMin} min since pickup).`,
        evidence: { travel_minutes: travelMin, speed_kmh: riderLoc.speed_kmh ?? null },
      };
    }

    return {
      category: 'UNKNOWN',
      is_delayed: false,
      reason:
        status.status === OrderStatus.DELIVERED
          ? 'Order has already been delivered.'
          : status.status === OrderStatus.CANCELLED
            ? 'Order has been cancelled.'
            : 'Insufficient data to classify delay.',
      evidence: { status: status.status },
    };
  }

  async ask(user: AuthUser, orderId: string, question: string) {
    await this.assertOrderOwnership(user, orderId);

    const toolsUsed = [
      'get_order_status',
      'get_rider_location',
      'calculate_order_eta',
      'get_order_timeline',
      'classify_delay_reason',
    ];

    // Always gather real grounded data from database/Redis tools.
    const [status, riderLocation, eta, timeline, delay] = await Promise.all([
      this.get_order_status(orderId),
      this.get_rider_location(orderId),
      this.calculate_order_eta(orderId),
      this.get_order_timeline(orderId),
      this.classify_delay_reason(orderId),
    ]);

    if (!status) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found.',
      });
    }

    const facts = { status, rider_location: riderLocation, eta, timeline, delay };

    const openaiKey = this.configService.get<string>('openaiApiKey');
    let answer: string;
    let mode: 'deterministic' | 'llm' = 'deterministic';

    if (openaiKey) {
      const llmAnswer = await this.generateGroundedLlmAnswer(
        openaiKey,
        question,
        facts,
      );
      if (llmAnswer) {
        answer = llmAnswer;
        mode = 'llm';
      } else {
        answer = this.buildDeterministicAnswer(question, facts);
      }
    } else {
      answer = this.buildDeterministicAnswer(question, facts);
    }

    return {
      order_id: orderId,
      question,
      answer,
      delay_reason: delay.category,
      delay_details: delay,
      grounded: true,
      mode,
      tools_used: toolsUsed,
      data: {
        status: status.status,
        payment_status: status.payment_status,
        restaurant_name: status.restaurant_name,
        total: status.total,
        rider_assigned: status.rider_assigned,
        rider_location: riderLocation,
        eta,
        timeline_event_count: timeline.length,
        latest_events: timeline.slice(-5),
      },
    };
  }

  private buildDeterministicAnswer(
    question: string,
    facts: {
      status: NonNullable<Awaited<ReturnType<SupportService['get_order_status']>>>;
      rider_location: Awaited<ReturnType<SupportService['get_rider_location']>>;
      eta: Awaited<ReturnType<SupportService['calculate_order_eta']>>;
      timeline: Awaited<ReturnType<SupportService['get_order_timeline']>>;
      delay: DelayClassification;
    },
  ): string {
    const q = question.toLowerCase();
    const { status, rider_location: loc, eta, delay } = facts;

    const isLateQuestion =
      q.includes('late') ||
      q.includes('delay') ||
      q.includes('why') ||
      q.includes('taking so long') ||
      q.includes('slow');

    const lines: string[] = [
      `Order ${status.order_id} from ${status.restaurant_name} is currently ${status.status} (payment: ${status.payment_status}).`,
    ];

    if (status.status === OrderStatus.DELIVERED) {
      lines.push(
        status.delivered_at
          ? `It was delivered at ${status.delivered_at}.`
          : 'It has been marked as delivered.',
      );
      return lines.join(' ');
    }

    if (status.status === OrderStatus.CANCELLED) {
      lines.push(
        status.cancelled_at
          ? `It was cancelled at ${status.cancelled_at}.`
          : 'It has been cancelled.',
      );
      return lines.join(' ');
    }

    if (isLateQuestion) {
      lines.push(`Delay classification: ${delay.category}. ${delay.reason}`);
    }

    if (!status.rider_assigned) {
      lines.push('No rider is assigned yet, so live rider location and ETA are unavailable.');
    } else if (!loc.available) {
      lines.push(
        `A rider is assigned, but live location and ETA are currently unavailable (${loc.reason ?? 'no recent GPS update'}).`,
      );
    } else {
      lines.push(
        `Latest rider coordinates: (${loc.lat}, ${loc.lng}), updated at ${loc.updated_at}.`,
      );
      if (eta.available && eta.eta_minutes !== null) {
        const legLabel =
          eta.leg === 'to_customer' ? 'to your delivery address' : 'to the restaurant';
        lines.push(
          `Estimated arrival ${legLabel}: approximately ${eta.eta_minutes} minute(s) (${eta.distance_km} km away).`,
        );
      } else {
        lines.push(`ETA is unavailable (${eta.reason ?? 'insufficient data'}).`);
      }
    }

    if (!isLateQuestion && delay.is_delayed) {
      lines.push(`Note: ${delay.category} detected — ${delay.reason}`);
    }

    return lines.join(' ');
  }

  private async generateGroundedLlmAnswer(
    apiKey: string,
    question: string,
    facts: Record<string, unknown>,
  ): Promise<string | null> {
    try {
      const model =
        this.configService.get<string>('openaiModel') || 'gpt-4o-mini';
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);

      const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          temperature: 0,
          messages: [
            {
              role: 'system',
              content:
                'You are Tomato Live order support. Answer ONLY using the provided JSON tool results. Never invent statuses, coordinates, riders, or ETAs. If location or ETA is unavailable, explicitly say it is unavailable.',
            },
            {
              role: 'user',
              content: `Question: ${question}\n\nTool Results:\n${JSON.stringify(facts)}`,
            },
          ],
        }),
      });
      clearTimeout(timeout);

      if (!response.ok) {
        return null;
      }
      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = data.choices?.[0]?.message?.content?.trim();
      return content || null;
    } catch (err) {
      this.logger.warn(
        `LLM support synthesis failed, using deterministic fallback: ${(err as Error).message}`,
      );
      return null;
    }
  }
}
