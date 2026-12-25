/**
 * Full End-to-End Integration & Concurrency Test Suite
 *
 * Requires live PostgreSQL + Redis + migrated schema.
 * Run with:
 *   RUN_INTEGRATION_TESTS=true DATABASE_URL=... REDIS_URL=... npm run test:integration
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OrderStatus } from '@prisma/client';
import * as crypto from 'crypto';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/infrastructure/database/prisma.service';
import { DispatchService } from '../../src/modules/dispatch/dispatch.service';

const shouldRun = process.env.RUN_INTEGRATION_TESTS === 'true';
const describeIf = shouldRun ? describe : describe.skip;

const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

function signWebhook(body: string, ts = Math.floor(Date.now() / 1000)): string {
  const v1 = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${ts}.${body}`)
    .digest('hex');
  return `t=${ts},v1=${v1}`;
}

describeIf('Tomato Live E2E & Concurrency Suite', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let dispatchService: DispatchService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();

    prisma = app.get(PrismaService);
    dispatchService = app.get(DispatchService);
  });

  afterAll(async () => {
    await app?.close();
  });

  async function createActors(riders = 3, riderCapacity = 1) {
    const res = await request(app.getHttpServer())
      .post('/api/eval/actors')
      .send({
        riders,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: riderCapacity,
      })
      .expect(201);
    return res.body;
  }

  async function createReadyOrder(customerToken: string, restaurant: any, idemKey: string) {
    const orderRes = await request(app.getHttpServer())
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', idemKey)
      .send({
        restaurant_id: restaurant.id,
        delivery_latitude: 12.9784,
        delivery_longitude: 77.6408,
        total: 1, // Must be ignored by server!
        items: [{ name: 'Biryani', quantity: 1, unit_price: 250 }],
      })
      .expect(201);

    expect(orderRes.body.total).toBe(250);
    const orderId = orderRes.body.id;

    // Concurrent duplicate payment webhooks
    const eventId = `evt_${crypto.randomUUID()}`;
    const body = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 250 },
    });
    const sig = signWebhook(body);

    const [w1, w2] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', sig)
        .send(body),
      request(app.getHttpServer())
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', sig)
        .send(body),
    ]);
    expect(w1.status).toBe(200);
    expect(w2.status).toBe(200);
    expect([w1.body.duplicate, w2.body.duplicate].filter(Boolean)).toHaveLength(1);

    await request(app.getHttpServer())
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: OrderStatus.ACCEPTED })
      .expect(200);

    await request(app.getHttpServer())
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: OrderStatus.READY })
      .expect(200);

    return orderId;
  }

  test('full order lifecycle: idempotency, webhook, dispatch, accept, deliver, release capacity', async () => {
    const actors = await createActors(2, 1);
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];
    const rider = actors.riders[0];

    const orderId = await createReadyOrder(customer.token, restaurant, `full-${Date.now()}`);

    // Invoke dispatch worker logic
    const dispatchResult = await dispatchService.dispatchOrder(orderId, 0);
    expect(dispatchResult.offerId).toBeDefined();

    // Fetch rider offers
    const offersRes = await request(app.getHttpServer())
      .get(`/api/riders/${dispatchResult.riderId}/offers`)
      .set(
        'Authorization',
        `Bearer ${actors.riders.find((r: any) => r.id === dispatchResult.riderId).token}`,
      )
      .expect(200);
    expect(offersRes.body.offers.length).toBeGreaterThanOrEqual(1);

    const targetRider = actors.riders.find((r: any) => r.id === dispatchResult.riderId) || rider;

    // Accept offer twice simultaneously -> zero duplicate assignments
    const [a1, a2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/riders/${targetRider.id}/offers/${dispatchResult.offerId}/accept`)
        .set('Authorization', `Bearer ${targetRider.token}`),
      request(app.getHttpServer())
        .post(`/api/riders/${targetRider.id}/offers/${dispatchResult.offerId}/accept`)
        .set('Authorization', `Bearer ${targetRider.token}`),
    ]);
    expect(a1.status).toBe(200);
    expect(a2.status).toBe(200);

    const assignments = await prisma.riderAssignment.findMany({
      where: { orderId, status: 'ACTIVE' },
    });
    expect(assignments).toHaveLength(1);

    // Pick up and deliver
    await request(app.getHttpServer())
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${targetRider.token}`)
      .send({ status: OrderStatus.PICKED_UP })
      .expect(200);

    await request(app.getHttpServer())
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${targetRider.token}`)
      .send({ status: OrderStatus.DELIVERED })
      .expect(200);

    // Capacity released back to 0
    const updatedRider = await prisma.rider.findUnique({ where: { id: targetRider.id } });
    expect(updatedRider?.activeLoad).toBe(0);
  });

  test('one rider with capacity=1 accepting two offers simultaneously wins exactly ONE', async () => {
    const actors = await createActors(1, 1);
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];
    const rider = actors.riders[0];

    const order1 = await createReadyOrder(customer.token, restaurant, `cap1-${Date.now()}`);
    const order2 = await createReadyOrder(customer.token, restaurant, `cap2-${Date.now()}`);

    const expiresAt = new Date(Date.now() + 30_000);
    const [offer1, offer2] = await Promise.all([
      prisma.dispatchOffer.create({
        data: { orderId: order1, riderId: rider.id, status: 'PENDING', expiresAt },
      }),
      prisma.dispatchOffer.create({
        data: { orderId: order2, riderId: rider.id, status: 'PENDING', expiresAt },
      }),
    ]);

    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/riders/${rider.id}/offers/${offer1.id}/accept`)
        .set('Authorization', `Bearer ${rider.token}`),
      request(app.getHttpServer())
        .post(`/api/riders/${rider.id}/offers/${offer2.id}/accept`)
        .set('Authorization', `Bearer ${rider.token}`),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);

    const riderAfter = await prisma.rider.findUnique({ where: { id: rider.id } });
    expect(riderAfter?.activeLoad).toBe(1);
  });

  test('late offer acceptance after 30s expiration returns 409', async () => {
    const actors = await createActors(1, 2);
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];
    const rider = actors.riders[0];

    const orderId = await createReadyOrder(customer.token, restaurant, `exp-${Date.now()}`);
    const expiredOffer = await prisma.dispatchOffer.create({
      data: {
        orderId,
        riderId: rider.id,
        status: 'PENDING',
        expiresAt: new Date(Date.now() - 5000),
      },
    });

    const res = await request(app.getHttpServer())
      .post(`/api/riders/${rider.id}/offers/${expiredOffer.id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`)
      .expect(409);

    expect(res.body.error.code).toBe('OFFER_EXPIRED');
  });
});
