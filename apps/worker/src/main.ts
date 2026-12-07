import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';
import { loadPhase7RuntimeConfig } from '../../../libs/meetings/src/infrastructure/nest/phase7-runtime-config';

async function bootstrap(): Promise<void> {
  const keyring = process.env.TRANSCRIPT_KEYRING_FILE;
  const interval = process.env.TRANSCRIPT_DISPATCH_INTERVAL_MS;
  if (interval !== undefined && !keyring)
    throw new Error('Transcript keyring required for dispatch');
  // Fail closed before Nest starts when Phase 7 is explicitly enabled and its
  // operator-managed configuration is missing or malformed.
  const phase7 =
    process.env.PHASE7_RUNTIME_ENABLED === 'true'
      ? loadPhase7RuntimeConfig(process.env, 'worker')
      : null;
  const root = phase7
    ? WorkerModule.registerProduction(phase7)
    : keyring
      ? WorkerModule.registerTranscriptKeyring(keyring, Number(interval))
      : WorkerModule;
  const app = await NestFactory.createApplicationContext(root);
  app.enableShutdownHooks();
  console.log('Meetwise worker started successfully');
}
void bootstrap();
