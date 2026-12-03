import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';

async function bootstrap(): Promise<void> {
  const keyring = process.env.TRANSCRIPT_KEYRING_FILE;
  const interval = process.env.TRANSCRIPT_DISPATCH_INTERVAL_MS;
  if (interval !== undefined && !keyring)
    throw new Error('Transcript keyring required for dispatch');
  const root = keyring
    ? WorkerModule.registerTranscriptKeyring(keyring, Number(interval))
    : WorkerModule;
  const app = await NestFactory.createApplicationContext(root);
  app.enableShutdownHooks();
  console.log('Meetwise worker started successfully');
}
void bootstrap();
