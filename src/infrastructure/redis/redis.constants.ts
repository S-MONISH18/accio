export const REDIS_KEYS = {
  RIDER_LOCATIONS: 'riders:locations',
  RIDER_SEEN: 'riders:seen',
  riderLocationMeta: (riderId: string) => `riders:loc:${riderId}`,
  riderDbSyncLock: (riderId: string) => `riders:db_sync:${riderId}`,
  riderActiveOrders: (riderId: string) => `riders:active_orders:${riderId}`,
  orderEventsChannel: (orderId: string) => `order:events:${orderId}`,
  riderOffersChannel: (riderId: string) => `rider:offers:${riderId}`,
  noRiderLogThrottle: (orderId: string) => `dispatch:no_rider_log:${orderId}`,
} as const;
