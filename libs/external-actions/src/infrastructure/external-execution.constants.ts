// Neutral queue contract shared by the API retry producer and the worker
// dispatcher/processor. Keeping it free of Nest or BullMQ classes lets the API
// import the contract without pulling worker-only classes into its bundle.
export const EXTERNAL_EXECUTION_QUEUE = 'external-execution';
export const EXTERNAL_EXECUTION_JOB = 'execute.create.v1';
export const EXTERNAL_EXECUTION_RETRY_JOB = 'execute.create.retry.v1';
export const EXTERNAL_EXECUTION_MAX_ATTEMPTS_ENV =
  'PHASE7_EXECUTION_MAX_ATTEMPTS';
export function executionAttemptLimit(value: unknown): number {
  if (value === undefined) return 3;
  const parsed = typeof value === 'string' ? Number(value) : value;
  if (
    typeof parsed !== 'number' ||
    !Number.isSafeInteger(parsed) ||
    parsed < 1 ||
    parsed > 100
  )
    throw new Error('phase7-runtime-config-invalid');
  return parsed;
}
export const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const jobId = (id: string) => 'execution-create-' + id;
// One deterministic job id per execution and attempt ordinal: duplicate
// operator retries collapse in BullMQ, while a later failure (a new ordinal)
// opens a fresh retry slot.
export const retryJobId = (id: string, attemptCount: number) =>
  'execution-create-' + id + '.retry.' + attemptCount;
