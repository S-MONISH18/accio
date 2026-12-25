import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, PaymentStatus, Prisma } from '@prisma/client';
import { moneyEquals } from '../../common/utils/decimal.util';
import { verifyWebhookSignature } from '../../common/utils/hmac.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { PaymentWebhookDto } from './dto/payment.dto';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly configService: ConfigService,
  ) {}

  async processWebhook(
    signatureHeader: string | undefined,
    rawBody: Buffer | string | undefined,
    dto: PaymentWebhookDto,
  ) {
    if (!rawBody || (Buffer.isBuffer(rawBody) && rawBody.length === 0)) {
      throw new BadRequestException({
        code: 'MISSING_RAW_BODY',
        message: 'Raw request body is required for webhook signature verification.',
      });
    }

    const secret =
      this.configService.get<string>('paymentWebhookSecret') ||
      'whsec_aiopen_r2_test';
    const toleranceSeconds =
      this.configService.get<number>('paymentWebhookToleranceSeconds') ?? 300;

    const verification = verifyWebhookSignature(
      signatureHeader,
      rawBody,
      secret,
      toleranceSeconds,
    );

    if (!verification.valid) {
      throw new UnauthorizedException({
        code: 'INVALID_WEBHOOK_SIGNATURE',
        message: `Webhook signature verification failed: ${verification.reason}`,
      });
    }

    const { id: eventId, type: eventType, data } = dto;
    const orderId = data.order_id;

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        // 1. Insert unique event ID first for atomic replay protection.
        await tx.paymentEvent.create({
          data: {
            eventId,
            eventType,
          },
        });

        // 2. Lock the order row so payment and restaurant acceptance serialize cleanly.
        const orderRows = await tx.$queryRaw<
          Array<{
            id: string;
            status: OrderStatus;
            total: Prisma.Decimal;
            paid_at: Date | null;
            restaurant_accepted_at: Date | null;
          }>
        >`
          SELECT id, status, total, paid_at, restaurant_accepted_at
          FROM orders
          WHERE id = ${orderId}::uuid
          FOR UPDATE
        `;

        if (orderRows.length === 0) {
          throw new NotFoundException({
            code: 'ORDER_NOT_FOUND',
            message: 'Order referenced by payment webhook was not found.',
          });
        }

        const order = orderRows[0];

        // 3. Verify webhook amount matches server-calculated order total.
        if (!moneyEquals(data.amount, order.total)) {
          throw new BadRequestException({
            code: 'PAYMENT_AMOUNT_MISMATCH',
            message: 'Webhook payment amount does not match order total.',
          });
        }

        if (eventType === 'payment.succeeded') {
          await tx.payment.update({
            where: { orderId },
            data: {
              status: PaymentStatus.SUCCEEDED,
              providerReference: data.provider_reference ?? eventId,
            },
          });

          const now = new Date();
          // Payment success MUST NOT automatically accept the order unless
          // restaurant acceptance has already been recorded.
          const shouldAccept =
            order.status === OrderStatus.PLACED &&
            order.restaurant_accepted_at !== null;
          const nextStatus = shouldAccept ? OrderStatus.ACCEPTED : order.status;

          await tx.order.update({
            where: { id: orderId },
            data: {
              paidAt: order.paid_at ?? now,
              status: nextStatus,
            },
          });

          await tx.orderEvent.create({
            data: {
              orderId,
              eventType: 'PAYMENT_SUCCEEDED',
              payload: {
                event_id: eventId,
                amount: Number(data.amount),
                provider_reference: data.provider_reference ?? eventId,
              },
            },
          });

          if (shouldAccept) {
            await tx.orderEvent.create({
              data: {
                orderId,
                eventType: 'ORDER_ACCEPTED',
                payload: { trigger: 'payment_succeeded_after_restaurant_accept' },
              },
            });
          }

          return {
            duplicate: false,
            accepted: shouldAccept,
            orderStatus: nextStatus,
            paymentStatus: PaymentStatus.SUCCEEDED,
          };
        }

        if (eventType === 'payment.failed') {
          await tx.payment.update({
            where: { orderId },
            data: {
              status: PaymentStatus.FAILED,
              providerReference: data.provider_reference ?? eventId,
            },
          });

          await tx.orderEvent.create({
            data: {
              orderId,
              eventType: 'PAYMENT_FAILED',
              payload: { event_id: eventId, amount: Number(data.amount) },
            },
          });

          return {
            duplicate: false,
            accepted: false,
            orderStatus: order.status,
            paymentStatus: PaymentStatus.FAILED,
          };
        }

        // Record unsupported/other signed event types without mutating order status.
        await tx.orderEvent.create({
          data: {
            orderId,
            eventType: `PAYMENT_WEBHOOK_${eventType.toUpperCase()}`,
            payload: { event_id: eventId },
          },
        });

        return {
          duplicate: false,
          accepted: false,
          orderStatus: order.status,
          paymentStatus: null,
        };
      });

      if (result.accepted) {
        await this.redis.publishOrderEvent(orderId, 'order.status', {
          order_id: orderId,
          status: OrderStatus.ACCEPTED,
        });
      }

      return {
        received: true,
        duplicate: false,
        event_id: eventId,
        order_id: orderId,
        order_status: result.orderStatus,
        payment_status: result.paymentStatus,
      };
    } catch (err) {
      // Unique constraint violation on payment_events.event_id = safe duplicate delivery!
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        this.logger.log(`Duplicate payment webhook ignored: event_id=${eventId}`);
        return {
          received: true,
          duplicate: true,
          event_id: eventId,
          message: 'Event already processed.',
        };
      }
      throw err;
    }
  }
}
