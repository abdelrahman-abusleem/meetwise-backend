import { createHash } from 'node:crypto';
import { isCalendarTimeZone } from '../../application/calendar/calendar-occurrence-sync';
import {
  GoogleCalendarGrantRevoked,
  readCalendarJson,
} from './google-calendar-oauth';
import type {
  CalendarOccurrence,
  CalendarOccurrencePage,
  CalendarOccurrenceReader,
  CalendarSyncSnapshot,
  CalendarSeriesSnapshot,
} from '../../application/calendar/calendar-occurrence-sync';

const EVENTS_URL =
  'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const DEFAULT_MAX_PAGES = 50;
const HARD_MAX_PAGES = 200;
const REQUEST_TIMEOUT_MS = 15_000;

async function classifyAuthFailure(response: Response): Promise<never> {
  if (response.status === 401) {
    throw new GoogleCalendarGrantRevoked('calendar-authorization-unavailable');
  }
  try {
    const parsed = await readCalendarJson(response, 32_768);
    const err = parsed.error;
    const errors =
      err && typeof err === 'object' && !Array.isArray(err)
        ? (err as Record<string, unknown>).errors
        : undefined;
    if (Array.isArray(errors)) {
      const reasons = errors
        .map((e) =>
          e && typeof e === 'object' && !Array.isArray(e)
            ? (e as Record<string, unknown>).reason
            : null,
        )
        .filter((r): r is string => typeof r === 'string');
      if (
        reasons.some(
          (r) => r === 'rateLimitExceeded' || r === 'userRateLimitExceeded',
        )
      ) {
        throw new Error('calendar-provider-unavailable');
      }
      if (
        reasons.some(
          (r) => r === 'insufficientPermissions' || r === 'authError',
        )
      ) {
        throw new GoogleCalendarGrantRevoked(
          'calendar-authorization-unavailable',
        );
      }
    }
  } catch (inner) {
    if (inner instanceof GoogleCalendarGrantRevoked) throw inner;
    if (
      inner instanceof Error &&
      inner.message === 'calendar-provider-unavailable'
    )
      throw inner;
  }
  throw new Error('calendar-authorization-unavailable');
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('calendar-provider-invalid-response');
  return Object.fromEntries(Object.entries(value));
}

function identifier(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > 1024 ||
    value === '.' ||
    value === '..'
  )
    throw new Error('calendar-provider-invalid-response');
  return value;
}

const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function normalizeInstant(value: unknown): string {
  const raw = identifier(value);
  const match = RFC3339.exec(raw);
  if (!match) throw new Error('calendar-provider-invalid-response');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const tzHour = match[10] ? Number(match[10]) : 0;
  const tzMinute = match[11] ? Number(match[11]) : 0;
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 23 ||
    tzMinute > 59
  )
    throw new Error('calendar-provider-invalid-response');
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  )
    throw new Error('calendar-provider-invalid-response');
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime()))
    throw new Error('calendar-provider-invalid-response');
  return date.toISOString();
}

function normalizeEvent(
  raw: unknown,
  calendarZone: string,
): CalendarOccurrence {
  const event = object(raw);
  const providerEventId = identifier(event.id);
  if (event.status === 'cancelled') {
    let eventId = providerEventId;
    let originalStartAtUtc: string | null = null;
    // Google can omit every tombstone field except id. Keep provider-ID
    // matching when the original slot is unavailable.
    if (typeof event.recurringEventId === 'string' && event.originalStartTime) {
      try {
        originalStartAtUtc = normalizeInstant(
          object(event.originalStartTime).dateTime,
        );
        eventId = identifier(event.recurringEventId);
      } catch {
        originalStartAtUtc = null;
      }
    }
    return {
      eventId,
      providerEventId,
      originalStartAtUtc,
      revision:
        typeof event.etag === 'string' && event.etag.length > 0
          ? identifier(event.etag)
          : 'cancelled-' +
            createHash('sha256').update(providerEventId).digest('hex'),
      state: 'CANCELLED',
      scheduledAtUtc: null,
      timeZone: null,
    };
  }
  if (event.status !== 'confirmed' && event.status !== 'tentative')
    throw new Error('calendar-provider-invalid-response');
  const recurring = event.recurringEventId !== undefined;
  const eventId = recurring
    ? identifier(event.recurringEventId)
    : providerEventId;
  const start = object(event.start);
  const original = recurring ? object(event.originalStartTime) : null;
  const originalStartAtUtc =
    original && original.date === undefined
      ? normalizeInstant(original.dateTime)
      : null;
  const revision = identifier(event.etag);
  if (start.date !== undefined || original?.date !== undefined) {
    return {
      eventId: originalStartAtUtc === null ? providerEventId : eventId,
      originalStartAtUtc,
      providerEventId,
      revision,
      state: 'UNSCHEDULABLE',
      scheduledAtUtc: null,
      timeZone: null,
    };
  }
  const timeZone = start.timeZone ?? calendarZone;
  if (!isCalendarTimeZone(timeZone))
    throw new Error('calendar-provider-invalid-response');
  return {
    eventId,
    providerEventId,
    originalStartAtUtc,
    revision,
    state: 'ACTIVE',
    scheduledAtUtc: normalizeInstant(start.dateTime),
    timeZone,
  };
}

export class GoogleCalendarOccurrenceReader implements CalendarOccurrenceReader {
  private readonly maxPages: number;

  constructor(
    private readonly accessToken: (
      snapshot: CalendarSyncSnapshot,
    ) => Promise<string>,
    private readonly request: typeof fetch = fetch,
    maxPages: number = DEFAULT_MAX_PAGES,
  ) {
    this.maxPages =
      Number.isInteger(maxPages) && maxPages >= 1 && maxPages <= HARD_MAX_PAGES
        ? maxPages
        : DEFAULT_MAX_PAGES;
  }

  async read(snapshot: CalendarSyncSnapshot): Promise<CalendarOccurrencePage> {
    const token = identifier(await this.accessToken(snapshot));
    // Restart without publishing an expired cursor or partial incremental pages.
    const result =
      (await this.fetchPages(snapshot.cursor, token)) ??
      (await this.fetchPages(null, token));
    if (result === null) throw new Error('calendar-provider-invalid-response');
    const occurrences = [...result.occurrences];
    // On a full scan, verify any bound event absent from the rolling expansion
    // horizon directly before letting the planner treat it as cancelled.
    if (result.fullSnapshot && snapshot.boundProviderEventIds?.length) {
      const seenProviderIds = new Set(
        occurrences
          .map((item) => item.providerEventId)
          .filter((id): id is string => typeof id === 'string'),
      );
      for (const boundId of snapshot.boundProviderEventIds) {
        if (seenProviderIds.has(boundId)) continue;
        const direct = await this.readEvent(boundId, token);
        if (direct !== null) {
          occurrences.push(normalizeEvent(direct, result.calendarZone));
        }
      }
    }
    const changedSeries = new Set(
      occurrences
        .filter((item) => item.originalStartAtUtc !== null)
        .map((item) => item.eventId),
    );
    const series: CalendarSeriesSnapshot[] = [];
    for (const id of snapshot.seriesIds ?? []) {
      if (!result.fullSnapshot && !changedSeries.has(id)) continue;
      const entry = await this.readSeries(id, token, result.calendarZone);
      if (entry !== null) series.push(entry);
    }
    const page: CalendarOccurrencePage = {
      occurrences,
      nextCursor: result.nextCursor,
      ...(result.fullSnapshot ? { fullSnapshot: true } : {}),
      ...(series.length ? { series } : {}),
    };
    return page;
  }

  async fetchEvent(
    snapshot: CalendarSyncSnapshot,
    id: string,
  ): Promise<CalendarOccurrence | null> {
    const token = identifier(await this.accessToken(snapshot));
    const event = await this.readEvent(id, token);
    if (event === null || event.recurrence !== undefined) return null;
    if (event.status === 'cancelled') return null;
    const start = object(event.start);
    if (start.date !== undefined) return null;
    const zone =
      start.timeZone === undefined
        ? await this.primaryTimeZone(token)
        : identifier(start.timeZone);
    const occurrence = normalizeEvent(event, zone);
    return occurrence?.state === 'ACTIVE' ? occurrence : null;
  }

  async fetchSeries(
    snapshot: CalendarSyncSnapshot,
    id: string,
  ): Promise<CalendarSeriesSnapshot | null> {
    return this.readSeries(id, identifier(await this.accessToken(snapshot)));
  }

  private async readSeries(
    id: string,
    token: string,
    fallbackTimeZone?: string,
  ): Promise<CalendarSeriesSnapshot | null> {
    const event = await this.readEvent(id, token);
    if (event === null || event.status === 'cancelled') return null;
    const recurrence: unknown = event.recurrence;
    const start = object(event.start);
    const timeZone =
      start.timeZone === undefined
        ? (fallbackTimeZone ?? (await this.primaryTimeZone(token)))
        : identifier(start.timeZone);
    if (
      !isCalendarTimeZone(timeZone) ||
      !Array.isArray(recurrence) ||
      recurrence.length === 0 ||
      recurrence.length > 32 ||
      !recurrence.every(
        (line): line is string =>
          typeof line === 'string' &&
          /^(RRULE|RDATE|EXRULE|EXDATE)(?:[:;])[^\r\n]{1,1000}$/.test(line),
      )
    )
      throw new Error('calendar-provider-invalid-response');
    return { eventId: id, recurrence, timeZone };
  }

  private async primaryTimeZone(token: string): Promise<string> {
    const url = new URL(EVENTS_URL);
    url.searchParams.set('fields', 'timeZone');
    url.searchParams.set('maxResults', '1');
    const response = await this.get(url, token);
    if (response.status === 401 || response.status === 403)
      await classifyAuthFailure(response);
    if (!response.ok) throw new Error('calendar-provider-unavailable');
    const { timeZone } = await readCalendarJson(response, 4096);
    if (!isCalendarTimeZone(timeZone))
      throw new Error('calendar-provider-invalid-response');
    return timeZone;
  }

  private async readEvent(
    id: string,
    token: string,
  ): Promise<Record<string, unknown> | null> {
    const url = new URL(EVENTS_URL + '/' + encodeURIComponent(identifier(id)));
    url.searchParams.set(
      'fields',
      'id,etag,status,originalStartTime,recurringEventId,start,recurrence',
    );
    const response = await this.get(url, token);
    if (response.status === 404 || response.status === 410) return null;
    if (response.status === 401 || response.status === 403)
      await classifyAuthFailure(response);
    if (!response.ok) throw new Error('calendar-provider-unavailable');
    const event = await readCalendarJson(response, 65_536);
    if (event.id !== id) throw new Error('calendar-provider-invalid-response');
    return event;
  }
  private async get(url: URL, token: string): Promise<Response> {
    try {
      return await this.request(url, {
        headers: { Authorization: 'Bearer ' + token },
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new Error('calendar-provider-unavailable');
    }
  }

  private async fetchPages(
    cursor: string | null,
    accessToken: string,
  ): Promise<
    (CalendarOccurrencePage & { readonly calendarZone: string }) | null
  > {
    const occurrences: CalendarOccurrence[] = [];
    const pageTokens = new Set<string>();
    const url = new URL(EVENTS_URL);
    url.searchParams.set('singleEvents', 'true');
    if (cursor !== null) url.searchParams.set('showDeleted', 'true');
    url.searchParams.set('maxResults', '250');
    url.searchParams.set(
      'fields',
      'nextPageToken,nextSyncToken,timeZone,items(id,etag,status,originalStartTime,recurringEventId,start)',
    );
    if (cursor !== null) url.searchParams.set('syncToken', cursor);

    for (let page = 0; page < this.maxPages; page++) {
      const response = await this.get(url, accessToken);
      if (response.status === 410 && cursor !== null) return null;
      if (response.status === 401 || response.status === 403)
        await classifyAuthFailure(response);
      if (!response.ok) throw new Error('calendar-provider-unavailable');

      const parsed = await readCalendarJson(response, 1_048_576);
      const calendarZone = identifier(parsed.timeZone);
      const items: unknown = parsed.items === undefined ? [] : parsed.items;
      if (!Array.isArray(items) || items.length > 250)
        throw new Error('calendar-provider-invalid-response');
      for (const item of items) {
        occurrences.push(normalizeEvent(item, calendarZone));
      }
      if (parsed.nextPageToken === undefined) {
        return {
          occurrences,
          nextCursor: identifier(parsed.nextSyncToken),
          fullSnapshot: cursor === null,
          calendarZone,
        };
      }
      const pageToken = identifier(parsed.nextPageToken);
      if (pageTokens.has(pageToken) || parsed.nextSyncToken !== undefined)
        throw new Error('calendar-provider-invalid-response');
      pageTokens.add(pageToken);
      url.searchParams.set('pageToken', pageToken);
    }
    throw new Error('calendar-provider-page-limit');
  }
}
