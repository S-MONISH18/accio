import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrderStatus, PaymentStatus, Prisma } from '@prisma/client';
import { computeWebhookSignature } from '../../src/common/utils/hmac.util';
import { PaymentsService } from '../../src/modules/payments/payments.service';

describe('PaymentsService Webhook Security & Replay Protection', () => {
  const secret = 'whsec_aiopen_r2_test';

  function setup(orderOverride: Partial<any> = {}) {
    const seenEvents = new Set<string>();
    const orderState = {
      id: '11111111-1111-1111-1111-111111111111',
      status: OrderStatus.PLACED,
      total: new Prisma.Decimal('250.00'),
      paid_at: null as Date | null,
      restaurant_accepted_at: null as Date | null,
      ...orderOverride,
    };

    const tx: any = {
      paymentEvent: {
        create: jest.fn(async ({ data }: any) => {
          if (seenEvents.has(data.eventId)) {
            throw new Prisma.PrismaClientKnownRequestError('Unique violation', {
              code: 'P2002',
              clientVersion: '5.22.0',
            });
          }
          seenEvents.add(data.eventId);
          return data;
        }),
      },
      $queryRaw: jest.fn(async () => [orderState]),
      payment: {
        update: jest.fn(async ({ data }: any) => data),
      },
      order: {
        update: jest.fn(async ({ data }: any) => {
          if (data.status) orderState.status = data.status;
          if (data.paidAt) orderState.paid_at = data.paidAt;
          return orderState;
        }),
      },
      orderEvent: {
        create: jest.fn(async ({ data }: any) => data),
      },
    };

    const prisma: any = {
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const redis: any = { publishOrderEvent: jest.fn() };
    const config = new ConfigService({
      paymentWebhookSecret: secret,
      paymentWebhookToleranceSeconds: 300,
    });

    return {
      service: new PaymentsService(prisma, redis, config),
      orderState,
      tx,
      redis,
    };
  }

  function makeSigned(bodyObj: unknown) {
    const raw = JSON.stringify(bodyObj);
    const ts = Math.floor(Date.now() / 1000);
    const sig = computeWebhookSignature(secret, ts, raw);
    return { raw: Buffer.from(raw, 'utf8'), header: `t=${ts},v1=${sig}` };
  }

  test('rejects invalid signature with 401', async () => {
    const { service } = setup();
    const dto = {
      id: 'evt_1',
      type: 'payment.succeeded',
      data: { order_id: '11111111-1111-1111-1111-111111111111', amount: 250 },
    };
    await expect(
      service.processWebhook('t=1700000000,v1=deadbeef', Buffer.from(JSON.stringify(dto)), dto),
    ).rejects.toThrow(UnauthorizedException);
  });

  test('payment success alone keeps order PLACED until restaurant accepts', async () => {
    const { service, orderState } = setup({ restaurant_accepted_at: null });
    const dto = {
      id: 'evt_2',
      type: 'payment.succeeded',
      data: { order_id: orderState.id, amount: 250 },
    };
    const { raw, header } = makeSigned(dto);

    const res = await service.processWebhook(header, raw, dto);
    expect(res.received).toBe(true);
    expect(res.duplicate).toBe(false);
    expect(res.order_status).toBe(OrderStatus.PLACED);
    expect(res.payment_status).toBe(PaymentStatus.SUCCEEDED);
    expect(orderState.paid_at).not.toBeNull();
  });

  test('transitions to ACCEPTED if restaurant acceptance was already recorded', async () => {
    const { service, orderState, redis } = setup({
      restaurant_accepted_at: new Date(),
    });
    const dto = {
      id: 'evt_3',
      type: 'payment.succeeded',
      data: { order_id: orderState.id, amount: 250 },
    };
    const { raw, header } = makeSigned(dto);

    const res = await service.processWebhook(header, raw, dto);
    expect(res.order_status).toBe(OrderStatus.ACCEPTED);
    expect(redis.publishOrderEvent).toHaveBeenCalledTimes(1);
  });

  test('handles duplicate event IDs idempotently without re-applying', async () => {
    const { service, orderState, tx } = setup();
    const dto = {
      id: 'evt_dup',
      type: 'payment.succeeded',
      data: { order_id: orderState.id, amount: 250 },
    };
    const { raw, header } = makeSigned(dto);

    const first = await service.processWebhook(header, raw, dto);
    const second = await service.processWebhook(header, raw, dto);

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(tx.payment.update).toHaveBeenCalledTimes(1);
  });

  test('rejects mismatched webhook amount', async () => {
    const { service, orderState } = setup();
    const dto = {
      id: 'evt_mismatch',
      type: 'payment.succeeded',
      data: { order_id: orderState.id, amount: 1.0 },
    };
    const { raw, header } = makeSigned(dto);

    await expect(service.processWebhook(header, raw, dto)).rejects.toThrow(
      BadRequestException,
    );
  });
});
