import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { ApiModule } from './api.module';
import { GlobalExceptionFilter } from './filters/global-exception.filter';
import { configureSwagger } from './swagger/swagger.config';
import cookieParser from 'cookie-parser';
import { loadPhase7RuntimeConfig } from '../../../libs/meetings/src/infrastructure/nest/phase7-runtime-config';

async function bootstrap() {
  // Fail closed before Nest starts when Phase 7 is explicitly enabled and its
  // operator-managed configuration is missing or malformed.
  const phase7 =
    process.env.PHASE7_RUNTIME_ENABLED === 'true'
      ? loadPhase7RuntimeConfig(process.env, 'api')
      : null;
  const app = await NestFactory.create(
    phase7 ? ApiModule.registerProduction(phase7) : ApiModule,
    { rawBody: true },
  );
  app.enableShutdownHooks();

  app.use(cookieParser());
  const configService = app.get(ConfigService);

  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      transformOptions: {
        exposeDefaultValues: true,
      },
      whitelist: true,
      forbidNonWhitelisted: true,
      validationError: {
        target: false,
        value: false,
      },
    }),
  );
  app.useGlobalFilters(new GlobalExceptionFilter());
  configureSwagger(app, configService);

  const port = configService.getOrThrow<number>('PORT');
  await app.listen(port);
}
void bootstrap();
