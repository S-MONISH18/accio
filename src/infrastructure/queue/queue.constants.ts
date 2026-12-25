export const DISPATCH_QUEUE_NAME = 'dispatch';

export const DISPATCH_JOBS = {
  DISPATCH_ORDER: 'dispatch-order',
  OFFER_TIMEOUT: 'offer-timeout',
  OFFLINE_SWEEP: 'offline-sweep',
} as const;

export interface DispatchOrderJobData {
  orderId: string;
  attempt?: number;
}

export interface OfferTimeoutJobData {
  offerId: string;
  orderId: string;
}
