/**
 * MW-031 Optional CRM Adapter Port.
 *
 * Per approved Owner Decision MW-031:
 * - CRM integration is OPTIONAL in Phase 1-7 MVP.
 * - The SALES department module MUST operate completely without any CRM provider
 *   configured (meetings, external guests, transcript capture, analysis, speaker
 *   verification, duplicate review, internal approval, and protected exports).
 * - This provider-independent port allows a future CRM adapter to be plugged in
 *   cleanly via Dependency Inversion without hardcoding any specific CRM vendor.
 */

export interface CrmRecordPayload {
  readonly executionId: string;
  readonly meetingId: string;
  readonly analysisItemId: string;
  readonly approvedRevision: number;
  readonly kind: string;
  readonly title: string;
  readonly body: string;
  readonly targetKey: string;
  readonly idempotencyKey: string;
}

export type CrmExecutionResult =
  | Readonly<{
      kind: 'CREATED';
      provider: string;
      externalId: string;
      externalUrl: string | null;
    }>
  | Readonly<{
      kind: 'REFUSED';
      reason: 'CRM_PROVIDER_NOT_CONFIGURED' | 'INVALID_PAYLOAD';
    }>
  | Readonly<{
      kind: 'FAILED';
      code: string;
    }>
  | Readonly<{
      kind: 'UNKNOWN';
    }>;

export interface CrmAdapterPort {
  readonly providerName: string | null;
  readonly configured: boolean;
  createRecord(payload: CrmRecordPayload): Promise<CrmExecutionResult>;
}

/**
 * Default standalone SALES adapter when no CRM provider is configured.
 * Truthfully refuses outbound CRM execution without failing unrelated SALES flows.
 */
export class UnconfiguredCrmAdapter implements CrmAdapterPort {
  readonly providerName = null;
  readonly configured = false;

  createRecord(_payload: CrmRecordPayload): Promise<CrmExecutionResult> {
    void _payload;
    return Promise.resolve(
      Object.freeze({
        kind: 'REFUSED' as const,
        reason: 'CRM_PROVIDER_NOT_CONFIGURED' as const,
      }),
    );
  }
}
