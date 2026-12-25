import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { WorkerModule } from './workers/worker.module';

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  // rawBody: true is REQUIRED for exact HMAC-SHA256 payment webhook verification.
  const app = await NestFactory.create(AppModule, {
    rawBody: true,
  });

  const configService = app.get(ConfigService);
  const port = configService.get<number>('port') ?? 3000;
  const corsOrigin = configService.get<string>('corsOrigin') || '*';
  const enableInProcessWorker =
    configService.get<boolean>('enableInProcessWorker') ?? false;

  app.use(
    helmet({
      contentSecurityPolicy: false, // Allows Swagger UI assets at /docs.
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  app.enableCors({
    origin: corsOrigin === '*' ? true : corsOrigin.split(',').map((s) => s.trim()),
    credentials: true,
  });

  app.setGlobalPrefix('api');

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: false, // Silently strips untrusted fields like client-supplied `total`.
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  app.enableShutdownHooks();

  // OpenAPI / Swagger documentation at /docs
  const swaggerConfig = new DocumentBuilder()
    .setTitle('Tomato Live API')
    .setDescription(
      'Production-grade Order Dispatch and Live Tracking Backend for food delivery (NestJS, PostgreSQL, Prisma, Redis GEO, BullMQ, SSE).',
    )
    .setVersion('1.0.0')
    .addBearerAuth()
    .build();

  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('docs', app, document, {
    swaggerOptions: {
      persistAuthorization: true,
    },
  });

  // Friendly root landing response so opening the base URL returns 200 OK instead of 404.
  const httpAdapter = app.getHttpAdapter();
  httpAdapter.get('/', (req, res) => {
    const info = {
      name: 'Tomato Live API',
      status: 'ok',
      version: '1.0.0',
      docs: '/docs',
      openapi: '/docs-json',
      health: '/api/health',
      api_base: '/api',
    };
    const accept = String(req.headers?.accept || '');
    if (accept.includes('text/html')) {
      res.type('html').status(200).send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Tomato Live API</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;max-width:680px;margin:48px auto;padding:0 20px;line-height:1.6;color:#111}
    .badge{display:inline-block;background:#16a34a;color:#fff;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:600}
    a{color:#dc2626;text-decoration:none;font-weight:600}a:hover{text-decoration:underline}
    ul{padding-left:20px}
    code{background:#f3f4f6;padding:2px 6px;border-radius:4px}
  </style>
</head>
<body>
  <h1>Tomato Live API <span class="badge">LIVE</span></h1>
  <p>Order Dispatch &amp; Live Tracking Backend (NestJS, PostgreSQL, Prisma, Redis GEO, BullMQ, SSE).</p>
  <ul>
    <li><a href="/docs">Swagger / OpenAPI Documentation</a> (<code>/docs</code>)</li>
    <li><a href="/docs-json">OpenAPI JSON Spec</a> (<code>/docs-json</code>)</li>
    <li><a href="/api/health">Health Check</a> (<code>/api/health</code>)</li>
    <li><a href="/api/restaurants">List Restaurants</a> (<code>/api/restaurants</code>)</li>
  </ul>
</body>
</html>`);
      return;
    }
    res.status(200).json(info);
  });

  await app.listen(port, '0.0.0.0');
  logger.log(`Tomato Live API running on http://localhost:${port}/api`);
  logger.log(`Swagger OpenAPI docs available at http://localhost:${port}/docs`);

  // Optional in-process worker mode for single-process local runs (still async via BullMQ!).
  if (enableInProcessWorker) {
    logger.warn(
      'ENABLE_IN_PROCESS_WORKER=true: starting BullMQ worker context inside API process.',
    );
    await NestFactory.createApplicationContext(WorkerModule);
  }
}

void bootstrap();
