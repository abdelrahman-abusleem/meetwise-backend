import { UnrecoverableError } from 'bullmq';
import {
  ExternalExecutionProcessor,
  EXTERNAL_EXECUTION_JOB,
  EXTERNAL_EXECUTION_RETRY_JOB,
  retryJobId,
} from './external-execution.module';

const EXECUTION_ID = '11111111-1111-1111-1111-111111111111';

function fakeJob(
  name: string,
  id: string,
  data: unknown,
): Parameters<ExternalExecutionProcessor['process']>[0] {
  return { name, id, data } as never;
}

describe('external execution processor job routing', () => {
  const build = () => {
    const runtime = {
      runTurn: jest.fn(() => Promise.resolve('ACK' as const)),
      retryProvenNoEffect: jest.fn(() => Promise.resolve('ACK' as const)),
    };
    const processor = new ExternalExecutionProcessor(runtime as never);
    return { runtime, processor };
  };

  it('routes dispatch jobs to the ordinary turn', async () => {
    const { runtime, processor } = build();
    await expect(
      processor.process(
        fakeJob(EXTERNAL_EXECUTION_JOB, 'execution-create-' + EXECUTION_ID, {
          executionId: EXECUTION_ID,
        }),
      ),
    ).resolves.toBeUndefined();
    expect(runtime.runTurn).toHaveBeenCalledWith(EXECUTION_ID);
    expect(runtime.retryProvenNoEffect).not.toHaveBeenCalled();
  });

  it('routes retry jobs to the fenced retry turn', async () => {
    const { runtime, processor } = build();
    await expect(
      processor.process(
        fakeJob(EXTERNAL_EXECUTION_RETRY_JOB, retryJobId(EXECUTION_ID, 2), {
          executionId: EXECUTION_ID,
          expectedAttemptCount: 2,
        }),
      ),
    ).resolves.toBeUndefined();
    expect(runtime.retryProvenNoEffect).toHaveBeenCalledWith(EXECUTION_ID, 2);
    expect(runtime.runTurn).not.toHaveBeenCalled();
  });

  it('refuses a retry job whose job id does not match the fenced ordinal', async () => {
    const { runtime, processor } = build();
    await expect(
      processor.process(
        fakeJob(EXTERNAL_EXECUTION_RETRY_JOB, retryJobId(EXECUTION_ID, 3), {
          executionId: EXECUTION_ID,
          expectedAttemptCount: 2,
        }),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(runtime.retryProvenNoEffect).not.toHaveBeenCalled();
  });

  it('refuses malformed dispatch and retry payloads', async () => {
    const { runtime, processor } = build();
    await expect(
      processor.process(
        fakeJob(EXTERNAL_EXECUTION_JOB, 'execution-create-' + EXECUTION_ID, {
          executionId: EXECUTION_ID,
          extra: 1,
        }),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(
      processor.process(
        fakeJob(EXTERNAL_EXECUTION_RETRY_JOB, retryJobId(EXECUTION_ID, 1), {
          executionId: EXECUTION_ID,
        }),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(
      processor.process(
        fakeJob('other.job', retryJobId(EXECUTION_ID, 1), {
          executionId: EXECUTION_ID,
          expectedAttemptCount: 1,
        }),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(runtime.runTurn).not.toHaveBeenCalled();
    expect(runtime.retryProvenNoEffect).not.toHaveBeenCalled();
  });

  it('surfaces non-ACK verdicts as unrecoverable failures', async () => {
    const runtime = {
      runTurn: jest.fn(() => Promise.resolve('RETRY_REQUIRED' as const)),
      retryProvenNoEffect: jest.fn(() => Promise.resolve('DEFER' as const)),
    };
    const processor = new ExternalExecutionProcessor(runtime as never);
    await expect(
      processor.process(
        fakeJob(EXTERNAL_EXECUTION_JOB, 'execution-create-' + EXECUTION_ID, {
          executionId: EXECUTION_ID,
        }),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(
      processor.process(
        fakeJob(EXTERNAL_EXECUTION_RETRY_JOB, retryJobId(EXECUTION_ID, 1), {
          executionId: EXECUTION_ID,
          expectedAttemptCount: 1,
        }),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });
});
