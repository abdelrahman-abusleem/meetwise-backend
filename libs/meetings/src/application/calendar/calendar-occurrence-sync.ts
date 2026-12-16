/** Normalized provider data. Provider adapters expand recurrence; never infer slots. */
export interface CalendarOccurrence {
  readonly eventId: string;
  readonly providerEventId?: string;
  readonly originalStartAtUtc: string | null;
  readonly revision: string;
  readonly state: 'ACTIVE' | 'CANCELLED' | 'UNSCHEDULABLE';
  readonly scheduledAtUtc: string | null;
  readonly timeZone: string | null;
}

export interface CalendarBinding {
  readonly meetingId: string;
  readonly eventId: string;
  readonly providerEventId?: string;
  readonly originalStartAtUtc: string | null;
  readonly sourceRevision: string;
  readonly scheduledAtUtc: string | null;
  readonly timeZone: string | null;
  readonly scheduleVersion: number;
  readonly lifecycle:
    'DRAFT' | 'SCHEDULED' | 'IN_PROGRESS' | 'ENDED' | 'CANCELLED';
  /** False after unlink, connection-owner change, or meeting-manager change. */
  readonly sourceAuthorized: boolean;
}

export type CalendarOccurrenceChange = Readonly<
  | {
      kind: 'RESCHEDULE';
      meetingId: string;
      expectedScheduleVersion: number;
      scheduledAtUtc: string;
      timeZone: string;
      sourceRevision: string;
    }
  | {
      kind: 'NOTICE';
      meetingId: string;
      sourceRevision: string;
      reason:
        | 'SOURCE_CANCELLED'
        | 'SOURCE_AUTHORITY_LOST'
        | 'MEETING_NOT_SCHEDULABLE';
    }
  | { kind: 'ACKNOWLEDGE'; meetingId: string; sourceRevision: string }
>;

function instant(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  )
    return false;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) && time.toISOString() === value;
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isCalendarTimeZone(value: unknown): value is string {
  if (!text(value) || value.length > 80 || /^[+-]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function occurrenceIdentity(
  eventId: string,
  originalStartAtUtc: string | null,
): string {
  return JSON.stringify([eventId, originalStartAtUtc]);
}

/** Opaque revisions are compared for equality, never lexically ordered. */
export function planCalendarOccurrences(
  bindings: readonly CalendarBinding[],
  occurrences: readonly CalendarOccurrence[],
  fullSnapshot = false,
): readonly CalendarOccurrenceChange[] {
  const incoming = new Map<string, CalendarOccurrence>();
  const providerTombstones = new Map<string, CalendarOccurrence>();
  const providerIds = new Set<string>();
  for (const occurrence of occurrences) {
    if (
      !text(occurrence.eventId) ||
      !text(occurrence.revision) ||
      (occurrence.originalStartAtUtc !== null &&
        !instant(occurrence.originalStartAtUtc)) ||
      !['ACTIVE', 'CANCELLED', 'UNSCHEDULABLE'].includes(occurrence.state) ||
      (occurrence.state === 'ACTIVE' &&
        (!instant(occurrence.scheduledAtUtc) ||
          !isCalendarTimeZone(occurrence.timeZone)))
    )
      throw new Error('calendar-occurrence-invalid');
    const identity = occurrenceIdentity(
      occurrence.eventId,
      occurrence.originalStartAtUtc,
    );
    if (incoming.has(identity))
      throw new Error('calendar-occurrence-duplicate');
    incoming.set(identity, occurrence);
    if (occurrence.providerEventId !== undefined) {
      if (
        !text(occurrence.providerEventId) ||
        providerIds.has(occurrence.providerEventId)
      )
        throw new Error('calendar-occurrence-duplicate');
      providerIds.add(occurrence.providerEventId);
      if (
        occurrence.state !== 'ACTIVE' &&
        occurrence.originalStartAtUtc === null
      )
        providerTombstones.set(occurrence.providerEventId, occurrence);
    }
  }
  const changes: CalendarOccurrenceChange[] = [];
  const seen = new Set<string>();
  for (const binding of bindings) {
    const identity = occurrenceIdentity(
      binding.eventId,
      binding.originalStartAtUtc,
    );
    if (
      seen.has(identity) ||
      !text(binding.meetingId) ||
      !text(binding.eventId) ||
      !text(binding.sourceRevision) ||
      typeof binding.sourceAuthorized !== 'boolean' ||
      (binding.originalStartAtUtc !== null &&
        !instant(binding.originalStartAtUtc)) ||
      !['DRAFT', 'SCHEDULED', 'IN_PROGRESS', 'ENDED', 'CANCELLED'].includes(
        binding.lifecycle,
      ) ||
      !Number.isInteger(binding.scheduleVersion) ||
      binding.scheduleVersion < 0
    )
      throw new Error('calendar-binding-invalid');
    seen.add(identity);
    let occurrence = incoming.get(identity);
    if (!occurrence && binding.providerEventId !== undefined)
      occurrence = providerTombstones.get(binding.providerEventId);
    // A completed full scan is authoritative for this calendar. Incremental
    // absence alone says nothing about an existing binding.
    if (!occurrence && fullSnapshot) {
      occurrence = {
        eventId: binding.eventId,
        originalStartAtUtc: binding.originalStartAtUtc,
        revision: 'missing-from-full-sync',
        state: 'CANCELLED',
        scheduledAtUtc: null,
        timeZone: null,
      };
    }
    if (!occurrence) continue;
    if (occurrence.revision === binding.sourceRevision) continue;
    if (binding.lifecycle !== 'SCHEDULED') {
      changes.push({
        kind: 'NOTICE',
        meetingId: binding.meetingId,
        sourceRevision: occurrence.revision,
        reason: 'MEETING_NOT_SCHEDULABLE',
      });
      continue;
    }
    if (!binding.sourceAuthorized) {
      changes.push({
        kind: 'NOTICE',
        meetingId: binding.meetingId,
        sourceRevision: occurrence.revision,
        reason: 'SOURCE_AUTHORITY_LOST',
      });
      continue;
    }
    if (occurrence.state === 'CANCELLED') {
      changes.push({
        kind: 'NOTICE',
        meetingId: binding.meetingId,
        sourceRevision: occurrence.revision,
        reason: 'SOURCE_CANCELLED',
      });
      continue;
    }
    if (occurrence.state === 'UNSCHEDULABLE') {
      changes.push({
        kind: 'NOTICE',
        meetingId: binding.meetingId,
        sourceRevision: occurrence.revision,
        reason: 'MEETING_NOT_SCHEDULABLE',
      });
      continue;
    }
    if (
      binding.scheduledAtUtc === occurrence.scheduledAtUtc &&
      binding.timeZone === occurrence.timeZone
    ) {
      changes.push({
        kind: 'ACKNOWLEDGE',
        meetingId: binding.meetingId,
        sourceRevision: occurrence.revision,
      });
      continue;
    }
    if (
      !instant(occurrence.scheduledAtUtc) ||
      !isCalendarTimeZone(occurrence.timeZone)
    )
      throw new Error('calendar-occurrence-invalid');
    if (binding.scheduleVersion >= 2147483647)
      throw new Error('calendar-schedule-version-exhausted');
    changes.push({
      kind: 'RESCHEDULE',
      meetingId: binding.meetingId,
      expectedScheduleVersion: binding.scheduleVersion,
      sourceRevision: occurrence.revision,
      scheduledAtUtc: occurrence.scheduledAtUtc,
      timeZone: occurrence.timeZone,
    });
  }
  return changes;
}

export interface CalendarSeriesSnapshot {
  readonly eventId: string;
  /** Provider-backed rules. Only the provider expands recurrence instances. */
  readonly recurrence: readonly string[];
  readonly timeZone: string;
}

export interface CalendarSyncSnapshot {
  readonly seriesIds?: readonly string[];
  readonly boundProviderEventIds?: readonly string[];
  readonly connectionId: string;
  readonly version: number;
  readonly cursor: string | null;
}

export interface CalendarOccurrencePage {
  readonly occurrences: readonly CalendarOccurrence[];
  /** Final incremental cursor, available only after all provider pages are read. */
  readonly nextCursor: string;
  readonly fullSnapshot?: boolean;
  readonly series?: readonly CalendarSeriesSnapshot[];
}

export interface CalendarOccurrenceReader {
  /** Fetch all pages outside a DB transaction; reject expired/revoked credentials. */
  read(snapshot: CalendarSyncSnapshot): Promise<CalendarOccurrencePage>;
}

export interface CalendarSyncRepository {
  /** Returns null for disconnected/unauthorized connections; never credentials. */
  snapshot(connectionId: string): Promise<CalendarSyncSnapshot | null>;
  /**
   * Lock and revalidate connection version/authority plus current binding facts.
   * Atomically persist all planned changes, scheduleVersion increments, ID-only
   * schedule outbox intents/notices, and cursor. Return CONFLICT without writes
   * when the snapshot changed. Retrying must not duplicate notices/outbox events.
   * Scope bindings to this connection; never pass unbound manual meetings.
   */
  commit(
    snapshot: CalendarSyncSnapshot,
    nextCursor: string,
    plan: (
      bindings: readonly CalendarBinding[],
    ) => readonly CalendarOccurrenceChange[],
    series?: readonly CalendarSeriesSnapshot[],
  ): Promise<'COMMITTED' | 'CONFLICT'>;
}

export class CalendarOccurrenceSync {
  constructor(
    private readonly repository: CalendarSyncRepository,
    private readonly reader: CalendarOccurrenceReader,
  ) {}

  async sync(
    connectionId: string,
    claimedVersion?: number,
  ): Promise<'COMMITTED' | 'CONFLICT' | 'UNAVAILABLE'> {
    if (!text(connectionId)) throw new Error('calendar-connection-invalid');
    const snapshot = await this.repository.snapshot(connectionId);
    if (!snapshot) return 'UNAVAILABLE';
    if (claimedVersion !== undefined && claimedVersion !== snapshot.version)
      return 'CONFLICT';
    if (
      snapshot.connectionId !== connectionId ||
      !Number.isSafeInteger(snapshot.version) ||
      snapshot.version < 0
    )
      throw new Error('calendar-snapshot-invalid');
    const page = await this.reader.read(snapshot);
    if (!text(page.nextCursor)) throw new Error('calendar-cursor-invalid');
    // Validate the entire batch even when the connection currently has no bindings.
    planCalendarOccurrences([], page.occurrences);
    return this.repository.commit(
      snapshot,
      page.nextCursor,
      (bindings) =>
        planCalendarOccurrences(bindings, page.occurrences, page.fullSnapshot),
      page.series,
    );
  }
}
