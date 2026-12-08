// Neutral queue contract shared by the API retry producer and the worker
// dispatcher/processor. Keeping it free of Nest or BullMQ classes lets the API
// import the contract without pulling worker-only classes into its bundle.
export const EXTERNAL_EXECUTION_QUEUE = 'external-execution';
export const EXTERNAL_EXECUTION_JOB = 'execute.create.v1';
export const EXTERNAL_EXECUTION_RETRY_JOB = 'execute.create.retry.v1';
export const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const jobId = (id: string) => 'execution-create-' + id;
// One deterministic job id per execution and attempt ordinal: duplicate
// operator retries collapse in BullMQ, while a later failure (a new ordinal)
// opens a fresh retry slot.
export const retryJobId = (id: string, attemptCount: number) =>
  'execution-create-' + id + '.retry.' + attemptCount;
