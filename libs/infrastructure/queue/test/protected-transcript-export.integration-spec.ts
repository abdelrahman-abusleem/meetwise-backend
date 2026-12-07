import { BullModule } from '@nestjs/bullmq';
import { Test, type TestingModule } from '@nestjs/testing';
import { Queue, QueueEvents } from 'bullmq';
import { randomUUID } from 'node:crypto';
import {
  PROTECTED_TRANSCRIPT_EXPORT_JOB,
  PROTECTED_TRANSCRIPT_EXPORT_QUEUE,
  PROTECTED_TRANSCRIPT_EXPORT_RUNTIME,
  ProtectedTranscriptExportProcessor,
} from '../../../meetings/src/infrastructure/nest/protected-transcript-export.module';
import { ProtectedTranscriptExportDispatcher } from '../../../meetings/src/infrastructure/export/protected-transcript-export-dispatcher';
import type { ProtectedTranscriptWorkerVerdict } from '../../../meetings/src/infrastructure/export/protected-transcript-export-runtime';

describe('Protected export queue boundary (disposable Redis)', () => {
  it('acknowledges only terminal verdicts and preserves unresolved work', async () => {
    const rawPort = process.env.MEETWISE_RESET_TEST_REDIS_PORT;
    const port = Number(rawPort);
    if (!rawPort || !Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error('Explicit disposable Redis port required');
    const connection = {
      host: '127.0.0.1',
      port,
      connectTimeout: 1000,
      retryStrategy: () => null,
    };
    const prefix = 'mw-protected-export-test-' + randomUUID();
    const queue = new Queue<unknown>(PROTECTED_TRANSCRIPT_EXPORT_QUEUE, {
      connection,
      prefix,
    });
    const events = new QueueEvents(PROTECTED_TRANSCRIPT_EXPORT_QUEUE, {
      connection,
      prefix,
    });
    const verdicts = new Map<string, ProtectedTranscriptWorkerVerdict>();
    const runTurn = jest.fn(
      (data: { exportId: string }): Promise<ProtectedTranscriptWorkerVerdict> =>
        Promise.resolve(verdicts.get(data.exportId) ?? 'REFUSED'),
    );
    let module: TestingModule | undefined;
    const errors: unknown[] = [];
    try {
      await Promise.all([queue.waitUntilReady(), events.waitUntilReady()]);
      const pendingId = randomUUID();
      verdicts.set(pendingId, 'ACK');
      const dispatcher = new ProtectedTranscriptExportDispatcher(
        {
          $queryRaw: () =>
            Promise.resolve([{ id: pendingId, createdAt: new Date() }]),
        },
        queue,
      );
      await dispatcher.dispatchPage(10);
      await dispatcher.dispatchPage(10);
      expect(await queue.getWaitingCount()).toBe(1);
      module = await Test.createTestingModule({
        imports: [
          BullModule.forRoot({ connection, prefix }),
          BullModule.registerQueue({
            name: PROTECTED_TRANSCRIPT_EXPORT_QUEUE,
          }),
        ],
        providers: [
          ProtectedTranscriptExportProcessor,
          {
            provide: PROTECTED_TRANSCRIPT_EXPORT_RUNTIME,
            useValue: { runTurn },
          },
        ],
      }).compile();
      await module.init();
      await module
        .get(ProtectedTranscriptExportProcessor)
        .worker.waitUntilReady();
      const pending = await queue.getJob('protected-export-' + pendingId);
      expect(pending?.data).toEqual({ exportId: pendingId });
      await pending?.waitUntilFinished(events, 5000);
      expect(await pending?.getState()).toBe('completed');
      for (const [verdict, reason] of [
        ['ACK', null],
        ['DEFER', 'protected-export-deferred'],
        ['RECONCILIATION_REQUIRED', 'protected-export-reconciliation-required'],
        ['REFUSED', 'protected-export-job-refused'],
      ] as const) {
        const exportId = randomUUID();
        verdicts.set(exportId, verdict);
        const job = await queue.add(
          PROTECTED_TRANSCRIPT_EXPORT_JOB,
          { exportId },
          { attempts: verdict === 'DEFER' ? 1 : 3 },
        );
        if (reason) {
          await expect(job.waitUntilFinished(events, 5000)).rejects.toThrow(
            reason,
          );
          expect(await job.getState()).toBe('failed');
        } else {
          await job.waitUntilFinished(events, 5000);
          expect(await job.getState()).toBe('completed');
        }
      }
      const calls = runTurn.mock.calls.length;
      expect(calls).toBe(5);
      const invalid = await queue.add(PROTECTED_TRANSCRIPT_EXPORT_JOB, {
        exportId: randomUUID(),
        content: 'synthetic',
      });
      await expect(invalid.waitUntilFinished(events, 5000)).rejects.toThrow(
        'protected-export-job-refused',
      );
      expect(runTurn).toHaveBeenCalledTimes(calls);
    } catch (error) {
      errors.push(error);
    } finally {
      for (const close of [
        async () => {
          await module?.close();
        },
        async () => events.close(),
        async () => {
          if (
            queue.opts.prefix !== prefix ||
            !prefix.startsWith('mw-protected-export-test-')
          )
            throw new Error('Queue fixture ownership mismatch');
          await queue.obliterate({ force: true });
        },
        async () => queue.close(),
      ]) {
        try {
          await close();
        } catch (error) {
          errors.push(error);
        }
      }
    }
    if (errors.length)
      throw new AggregateError(errors, 'Protected export queue test failed');
  });
});
