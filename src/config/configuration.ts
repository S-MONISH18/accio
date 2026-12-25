export interface AppConfig {
  nodeEnv: string;
  port: number;
  corsOrigin: string;
  databaseUrl: string;
  redisUrl: string;
  jwtSecret: string;
  jwtExpiresIn: string;
  paymentWebhookSecret: string;
  paymentWebhookToleranceSeconds: number;
  dispatchRadiusKm: number;
  dispatchOfferTimeoutSeconds: number;
  dispatchMaxRetries: number;
  riderOfflineAfterSeconds: number;
  riderAvgSpeedKmh: number;
  gpsSmoothingAlpha: number;
  enableInProcessWorker: boolean;
  enableEvalEndpoints: boolean;
  throttleTtlSeconds: number;
  throttleLimit: number;
  openaiApiKey: string;
  openaiModel: string;
}

export default (): AppConfig => ({
  nodeEnv: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '3000', 10),
  corsOrigin: process.env.CORS_ORIGIN || '*',
  databaseUrl:
    process.env.DATABASE_URL ||
    'postgresql://postgres:postgres@localhost:5432/tomato_live?schema=public',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: process.env.JWT_SECRET || 'tomato-live-dev-secret-change-in-production',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '24h',
  paymentWebhookSecret:
    process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  paymentWebhookToleranceSeconds: parseInt(
    process.env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS || '300',
    10,
  ),
  dispatchRadiusKm: parseFloat(process.env.DISPATCH_RADIUS_KM || '5'),
  dispatchOfferTimeoutSeconds: parseInt(
    process.env.DISPATCH_OFFER_TIMEOUT_SECONDS || '30',
    10,
  ),
  dispatchMaxRetries: parseInt(process.env.DISPATCH_MAX_RETRIES || '10', 10),
  riderOfflineAfterSeconds: parseInt(
    process.env.RIDER_OFFLINE_AFTER_SECONDS || '60',
    10,
  ),
  riderAvgSpeedKmh: parseFloat(process.env.RIDER_AVG_SPEED_KMH || '25'),
  gpsSmoothingAlpha: parseFloat(process.env.GPS_SMOOTHING_ALPHA || '0.7'),
  enableInProcessWorker: process.env.ENABLE_IN_PROCESS_WORKER === 'true',
  enableEvalEndpoints: process.env.ENABLE_EVAL_ENDPOINTS === 'true',
  throttleTtlSeconds: parseInt(process.env.THROTTLE_TTL_SECONDS || '60', 10),
  throttleLimit: parseInt(process.env.THROTTLE_LIMIT || '2000', 10),
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
});
