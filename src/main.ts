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
