/**
 * Tomato Live Dispatch Simulator
 *
 * Exercises a running Tomato Live API + Worker stack:
 * - Creates 100 riders (capacity 2), 5 restaurants, and 20 customers via /api/eval/actors
 * - Generates & continuously moves rider locations every 5 seconds
 * - Creates 200 orders with Idempotency-Key
 * - Sends HMAC-SHA256 signed payment.succeeded webhooks
 * - Transitions orders ACCEPTED -> READY (triggering async BullMQ dispatch)
 * - Simulates rider offer acceptance and intentional timeouts (~15% timeout rate)
 * - Prints detailed assignment stats and checks for duplicate assignments or capacity violations
 *
 * Usage:
 *   API_BASE_URL=http://localhost:3000/api PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test npm run simulate
 */
import * as crypto from 'crypto';

const API_BASE_URL = process.env.API_BASE_URL || 'http://localhost:3000/api';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const RIDER_COUNT = Number(process.env.SIM_RIDERS || 100);
const ORDER_COUNT = Number(process.env.SIM_ORDERS || 200);
const RESTAURANT_COUNT = Number(process.env.SIM_RESTAURANTS || 5);
const CUSTOMER_COUNT = Number(process.env.SIM_CUSTOMERS || 20);
const RIDER_CAPACITY = Number(process.env.SIM_RIDER_CAPACITY || 2);
const TIMEOUT_PROBABILITY = Number(process.env.SIM_TIMEOUT_PROBABILITY || 0.15);

const CENTER = { lat: 12.9716, lng: 77.5946 };

interface RiderActor {
  id: string;
  token: string;
  capacity: number;
  lat: number;
  lng: number;
  activeLoad: number;
  maxObservedLoad: number;
}

interface RestaurantActor {
  id: string;
  token: string;
}

interface CustomerActor {
  id: string;
  token: string;
}

function jitter(base: number, delta: number): number {
  return Number((base + (Math.random() * 2 - 1) * delta).toFixed(6));
}

function signWebhook(body: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${t}.${body}`)
    .digest('hex');
  return `t=${t},v1=${v1}`;
}

async function apiRequest<T = any>(
  path: string,
  options: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<{ status: number; data: T }> {
  const rawBody =
    options.body !== undefined
      ? typeof options.body === 'string'
        ? options.body
        : JSON.stringify(options.body)
      : undefined;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.headers || {}),
  };

  const res = await fetch(`${API_BASE_URL}${path}`, {
    method: options.method || 'GET',
    headers,
    body: rawBody,
  });

  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<void>,
) {
  let cursor = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

async function main() {
  console.log('=== Tomato Live Dispatch Simulator ===');
  console.log(`API: ${API_BASE_URL}`);
  console.log(
    `Riders: ${RIDER_COUNT} (cap=${RIDER_CAPACITY}), Orders: ${ORDER_COUNT}, Timeout rate: ${(TIMEOUT_PROBABILITY * 100).toFixed(0)}%`,
  );

  // 1. Check health
  const health = await apiRequest('/health');
  if (health.status !== 200) {
    throw new Error(`API health check failed (${health.status}): ${JSON.stringify(health.data)}`);
  }

  // 2. Provision actors via /eval/actors
  console.log('Creating eval actors...');
  const actorsRes = await apiRequest<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: RestaurantActor[];
    customers: CustomerActor[];
  }>('/eval/actors', {
    method: 'POST',
    body: {
      riders: RIDER_COUNT,
      restaurants: RESTAURANT_COUNT,
      customers: CUSTOMER_COUNT,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    },
  });

  if (actorsRes.status !== 201) {
    throw new Error(
      `Failed to create eval actors (${actorsRes.status}): ${JSON.stringify(actorsRes.data)}`,
    );
  }

  const riders: RiderActor[] = actorsRes.data.riders.map((r) => ({
    ...r,
    lat: jitter(CENTER.lat, 0.015),
    lng: jitter(CENTER.lng, 0.015),
    activeLoad: 0,
    maxObservedLoad: 0,
  }));
  const restaurants = actorsRes.data.restaurants;
  const customers = actorsRes.data.customers;

  // 3. Initial GPS pings for all riders
  console.log('Sending initial GPS pings...');
  await runPool(riders, 25, async (rider) => {
    await apiRequest(`/riders/${rider.id}/location`, {
      method: 'POST',
      token: rider.token,
      body: { lat: rider.lat, lng: rider.lng, speed: 22, heading: Math.floor(Math.random() * 360) },
    });
  });

  // 4. Create orders, pay via signed webhook, restaurant accept, mark READY
  const orderIds: string[] = [];
  const orderToRestaurant = new Map<string, RestaurantActor>();
  const orderAssignmentCount = new Map<string, Set<string>>();
  const assignedOrders = new Set<string>();
  const acceptedOfferIds = new Set<string>();
  const intentionallyTimedOutOffers = new Set<string>();
  let paymentFailures = 0;
  let duplicateAssignments = 0;
  let capacityViolations = 0;
  let acceptedOffers = 0;
  let conflictedAccepts = 0;

  console.log(`Creating and preparing ${ORDER_COUNT} orders...`);
  const indices = Array.from({ length: ORDER_COUNT }, (_, i) => i);
  await runPool(indices, 20, async (i) => {
    const customer = customers[i % customers.length];
    const restaurant = restaurants[i % restaurants.length];
    const unitPrice = 200 + (i % 5) * 25;

    const createRes = await apiRequest<{ id: string; total: number; status: string }>(
      '/orders',
      {
        method: 'POST',
        token: customer.token,
        headers: { 'Idempotency-Key': `sim-${Date.now()}-${i}` },
        body: {
          restaurant_id: restaurant.id,
          delivery_latitude: jitter(CENTER.lat, 0.02),
          delivery_longitude: jitter(CENTER.lng, 0.02),
          items: [{ name: 'Simulator Combo Meal', quantity: 1, unit_price: unitPrice }],
        },
      },
    );

    if (createRes.status !== 201 || !createRes.data.id) {
      throw new Error(`Order create failed for #${i}: ${JSON.stringify(createRes.data)}`);
    }

    const orderId = createRes.data.id;
    orderIds.push(orderId);
    orderToRestaurant.set(orderId, restaurant);

    // Send HMAC-signed payment.succeeded webhook
    const webhookBody = JSON.stringify({
      id: `evt_sim_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: {
        order_id: orderId,
        amount: createRes.data.total,
      },
    });
    const payRes = await apiRequest('/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook(webhookBody) },
      body: webhookBody,
    });
    if (payRes.status !== 200) {
      paymentFailures++;
    }

    // Restaurant accepts order & marks it READY (triggers async BullMQ dispatch)
    await apiRequest(`/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    await apiRequest(`/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' },
    });
  });

  // 5. Simulate rider movement + offer polling/acceptance/timeout
  console.log('Simulating rider movement and offer acceptance...');
  const deadline = Date.now() + 90_000;
  let lastMoveAt = 0;

  while (Date.now() < deadline && assignedOrders.size < orderIds.length) {
    // Move riders every 5 seconds
    if (Date.now() - lastMoveAt >= 5000) {
      lastMoveAt = Date.now();
      await runPool(riders, 25, async (rider) => {
        rider.lat = jitter(rider.lat, 0.0012);
        rider.lng = jitter(rider.lng, 0.0012);
        await apiRequest(`/riders/${rider.id}/location`, {
          method: 'POST',
          token: rider.token,
          body: { lat: rider.lat, lng: rider.lng, speed: 20 + Math.random() * 12 },
        });
      });
    }

    // Poll offers for riders and accept (or let a small % time out)
    await runPool(riders, 25, async (rider) => {
      const offersRes = await apiRequest<{
        offers: Array<{ offer_id: string; order_id: string }>;
      }>(`/riders/${rider.id}/offers`, {
        token: rider.token,
      });

      const offers = offersRes.data?.offers || [];
      for (const offer of offers) {
        if (
          acceptedOfferIds.has(offer.offer_id) ||
          intentionallyTimedOutOffers.has(offer.offer_id)
        ) {
          continue;
        }

        // Simulate occasional offer timeouts so retry-to-next-rider is exercised.
        if (Math.random() < TIMEOUT_PROBABILITY) {
          intentionallyTimedOutOffers.add(offer.offer_id);
          continue;
        }

        const acceptRes = await apiRequest<{
          accepted?: boolean;
          order_id?: string;
          active_load?: number;
          capacity?: number;
        }>(`/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
          method: 'POST',
          token: rider.token,
        });

        if (acceptRes.status === 200 && acceptRes.data.accepted) {
          acceptedOffers++;
          acceptedOfferIds.add(offer.offer_id);
          assignedOrders.add(offer.order_id);

          const set = orderAssignmentCount.get(offer.order_id) || new Set<string>();
          set.add(rider.id);
          orderAssignmentCount.set(offer.order_id, set);
          if (set.size > 1) {
            duplicateAssignments++;
          }

          const observed = acceptRes.data.active_load ?? 0;
          rider.activeLoad = observed;
          rider.maxObservedLoad = Math.max(rider.maxObservedLoad, observed);
          if (observed > rider.capacity) {
            capacityViolations++;
          }
        } else if (acceptRes.status === 409) {
          conflictedAccepts++;
        }
      }
    });

    process.stdout.write(
      `\rAssigned: ${assignedOrders.size}/${orderIds.length} | Accepted: ${acceptedOffers} | TimedOut(sim): ${intentionallyTimedOutOffers.size} | 409s: ${conflictedAccepts}   `,
    );

    if (assignedOrders.size < orderIds.length) {
      await sleep(1000);
    }
  }

  console.log('\n');

  // 6. Verify all orders via GET /orders/:id using restaurant token
  let verifiedDuplicates = 0;
  const riderAssignedTotals = new Map<string, number>();

  await runPool(orderIds, 25, async (orderId) => {
    const rest = orderToRestaurant.get(orderId)!;
    const res = await apiRequest<{ rider_id: string | null }>(`/orders/${orderId}`, {
      token: rest.token,
    });
    if (res.status === 200 && res.data.rider_id) {
      const count = (riderAssignedTotals.get(res.data.rider_id) || 0) + 1;
      riderAssignedTotals.set(res.data.rider_id, count);
    }
  });

  for (const [riderId, count] of riderAssignedTotals.entries()) {
    const rider = riders.find((r) => r.id === riderId);
    if (rider && count > rider.capacity) {
      capacityViolations++;
      console.error(`CAPACITY VIOLATION: rider ${riderId} assigned ${count} > ${rider.capacity}`);
    }
  }

  for (const [orderId, set] of orderAssignmentCount.entries()) {
    if (set.size > 1) {
      verifiedDuplicates++;
      console.error(`DUPLICATE ASSIGNMENT: order ${orderId} -> ${Array.from(set).join(', ')}`);
    }
  }

  console.log('=== Simulation Summary ===');
  console.log(`Total orders created:        ${orderIds.length}`);
  console.log(`Orders assigned:             ${assignedOrders.size}`);
  console.log(`Unassigned orders:           ${orderIds.length - assignedOrders.size}`);
  console.log(`Payment webhook failures:    ${paymentFailures}`);
  console.log(`Simulated offer timeouts:    ${intentionallyTimedOutOffers.size}`);
  console.log(`Offer accept conflicts (409):${conflictedAccepts}`);
  console.log(`Duplicate assignments:       ${duplicateAssignments + verifiedDuplicates}`);
  console.log(`Capacity violations:         ${capacityViolations}`);
  console.log('==========================');

  if (duplicateAssignments > 0 || verifiedDuplicates > 0 || capacityViolations > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
