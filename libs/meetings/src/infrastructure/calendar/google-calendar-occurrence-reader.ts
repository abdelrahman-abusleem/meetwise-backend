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
          (r) =>
            r === 'insufficientPermissions' ||
            r === 'authError' ||
            r === 'forbidden',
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
    value.length > 8192
  )
    throw new Error('calendar-provider-invalid-response');
  return value;
}

function normalizeInstant(value: unknown): string {
  const raw = identifier(value);
  if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(raw))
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
    const changedSeries = new Set(
      result.occurrences
        .filter((item) => item.originalStartAtUtc !== null)
        .map((item) => item.eventId),
    );
    const series: CalendarSeriesSnapshot[] = [];
    for (const id of snapshot.seriesIds ?? []) {
      if (!result.fullSnapshot && !changedSeries.has(id)) continue;
      const entry = await this.readSeries(id, token);
      if (entry !== null) series.push(entry);
    }
    return series.length ? { ...result, series } : result;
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
  ): Promise<CalendarSeriesSnapshot | null> {
    const event = await this.readEvent(id, token);
    if (event === null || event.status === 'cancelled') return null;
    const recurrence: unknown = event.recurrence;
    const timeZone = identifier(object(event.start).timeZone);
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
  ): Promise<CalendarOccurrencePage | null> {
    const occurrences: CalendarOccurrence[] = [];
    const pageTokens = new Set<string>();
    const url = new URL(EVENTS_URL);
    url.searchParams.set('singleEvents', 'true');
    url.searchParams.set('showDeleted', 'true');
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
