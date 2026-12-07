// Dedicated queue for outbox event publication. Nothing consumes it as
// business work; it is the wake-up channel that marks events dispatched.
// Feature workers reconcile directly from PostgreSQL.
export const PHASE7_OUTBOX_QUEUE = 'phase7-outbox';

export const PHASE7_OUTBOX_JOB = 'phase7.outbox.v1';
