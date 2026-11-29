import {
  EXPORT_GENERATION_CONSUMER,
  ExportGenerationPolicy,
  type ExportGenerationTurnFact,
} from '../domain/export-generation.policy';
import type {
  ExportGenerationRepository,
  GenerationSourceCommand,
} from './export-generation.repository';
import type { ExportGeneratorPort } from './export-generator.port';
import type { ExportObjectStorePort } from './export-object-store.port';
import type { ExportRequestService } from './export-request.service';

export interface ExportGenerationStageFact {
  readonly stage: string;
  readonly exportId: string;

  readonly label?: string;

  readonly storageRef?: string;
  readonly byteLength?: number;
}

export type ExportGenerationTurnOutcome = Readonly<
  | {
      kind: 'REFUSED';
      reason: string;
      preventEnumeration: boolean;
    }
  | {
      kind: 'REPLAYED';
      outcome: string;
      processedAt: string | null;
    }
  | {
      kind: 'CLAIM_REFUSED';
      label: string;
    }
  | {
      kind: 'FAILED';
      stage: 'SOURCE_FACTS' | 'RENDER' | 'STORAGE_DECLINED';
      label: string;
    }
  | {
      kind: 'FAILED_UNREPORTED';
      stage: 'SOURCE_FACTS' | 'RENDER' | 'STORAGE_DECLINED';
      label: string;
    }
  | {
      kind: 'REPORT_REFUSED';
      label: string;
    }
  | { kind: 'UNRESOLVED_STORAGE_EFFECT' }
  | {
      kind: 'COMPLETED';
      storageRef: string;
      byteLength: number;
    }
>;

export class ExportGenerationService {
  private readonly repository: ExportGenerationRepository;
  private readonly exportService: ExportRequestService;
  private readonly generator: ExportGeneratorPort;
  private readonly objectStore: ExportObjectStorePort;
  private readonly policy: ExportGenerationPolicy;

  constructor(
    repository: ExportGenerationRepository,
    exportService: ExportRequestService,
    generator: ExportGeneratorPort,
    objectStore: ExportObjectStorePort,
    policy?: ExportGenerationPolicy,
  ) {
    this.repository = repository;
    this.exportService = exportService;
    this.generator = generator;
    this.objectStore = objectStore;
    this.policy = policy ?? new ExportGenerationPolicy();
  }

  async processGenerationTurn(
    turn: unknown,
  ): Promise<ExportGenerationTurnOutcome> {
    const gate = this.policy.authorizeTurn(turn);
    if (gate.ok !== true) {
      return Object.freeze({
        kind: 'REFUSED' as const,
        reason: gate.reason,
        preventEnumeration: gate.preventEnumeration,
      });
    }
    const fact = turn as ExportGenerationTurnFact;

    const receipt = await this.repository.findInboxOutcome(
      EXPORT_GENERATION_CONSUMER,
      fact.eventId,
    );
    if (receipt !== null) {
      if (
        receipt.consumer !== EXPORT_GENERATION_CONSUMER ||
        receipt.eventId !== fact.eventId ||
        receipt.id !==
          this.policy.composeInboxReceiptId(
            EXPORT_GENERATION_CONSUMER,
            fact.eventId,
          )
      ) {
        throw new Error('export-generation-receipt-identity-mismatch');
      }
      this.requireBoundOutcome(receipt.outcome, fact.exportId);
      return Object.freeze({
        kind: 'REPLAYED' as const,
        outcome: receipt.outcome,
        processedAt: receipt.processedAt,
      });
    }

    const claim = await this.exportService.claimForProcessing({
      exportId: fact.exportId,
    });
    if (claim.ok !== true) {
      const written = await this.recordTurnOutcome(fact, {
        stage: 'CLAIM_REFUSED',
        exportId: fact.exportId,
        label: claim.reason,
      });
      if (written.raced) {
        return this.replayedResult(written.outcome, fact.exportId);
      }
      return Object.freeze({
        kind: 'CLAIM_REFUSED' as const,
        label: claim.reason,
      });
    }

    const source: GenerationSourceCommand = {
      exportId: fact.exportId,
      meetingId: claim.meetingId,
      kind: claim.kind,
      format: claim.format,
    };
    const loaded = await this.repository.loadSourceFacts(source);
    if (loaded.found !== true && loaded.found !== false) {
      throw new Error('export-generation-row-mapping-corrupt');
    }
    if (!loaded.found) {
      if (
        loaded.reason !== 'EXPORT_CONTENT_MISSING' &&
        loaded.reason !== 'SOURCE_KIND_UNMAPPABLE'
      ) {
        throw new Error('export-generation-row-mapping-corrupt');
      }
      return this.declareFailed(fact, 'SOURCE_FACTS', loaded.reason);
    }
    const bundleGate = this.policy.validateSourceBundle(loaded.bundle);
    if (bundleGate.ok !== true) {
      throw new Error('export-generation-row-mapping-corrupt');
    }

    let rendered: Uint8Array;
    try {
      const artifact = await this.generator.renderArtifact({
        exportId: fact.exportId,
        kind: claim.kind,
        format: claim.format,
        sourceRows: loaded.bundle.rows,
      });
      if (
        !(artifact.bytes instanceof Uint8Array) ||
        artifact.bytes.length === 0
      ) {
        throw new Error('export-generator-empty-artifact');
      }
      rendered = artifact.bytes;
    } catch {
      return this.declareFailed(fact, 'RENDER', 'EXPORT_RENDER_FAILED');
    }

    const stored = await this.objectStore.storeArtifact({
      exportId: fact.exportId,
      kind: claim.kind,
      format: claim.format,
      content: rendered,
    });
    if (stored.outcome === 'UNKNOWN_EFFECT') {
      const written = await this.recordTurnOutcome(fact, {
        stage: 'UNRESOLVED_STORAGE',
        exportId: fact.exportId,
      });
      if (written.raced) {
        return this.replayedResult(written.outcome, fact.exportId);
      }
      return Object.freeze({ kind: 'UNRESOLVED_STORAGE_EFFECT' as const });
    }
    if (stored.outcome === 'DECLINED') {
      return this.declareFailed(
        fact,
        'STORAGE_DECLINED',
        'EXPORT_STORAGE_DECLINED',
      );
    }
    if (
      stored.outcome !== 'STORED' ||
      typeof stored.storageRef !== 'string' ||
      stored.storageRef.trim() === '' ||
      typeof stored.byteLength !== 'number' ||
      !Number.isSafeInteger(stored.byteLength) ||
      stored.byteLength <= 0 ||
      stored.byteLength !== rendered.byteLength
    ) {
      throw new Error('export-generation-object-store-contract-violation');
    }

    const report = await this.exportService.reportCompletion({
      exportId: fact.exportId,
      outcome: 'SUCCEEDED',
    });
    if (report.ok !== true) {
      const written = await this.recordTurnOutcome(fact, {
        stage: 'REPORT_REFUSED',
        exportId: fact.exportId,
        label: report.reason,
        storageRef: stored.storageRef,
        byteLength: stored.byteLength,
      });
      if (written.raced) {
        return this.replayedResult(written.outcome, fact.exportId);
      }

      return Object.freeze({
        kind: 'REPORT_REFUSED' as const,
        label: report.reason,
      });
    }

    const done = await this.recordTurnOutcome(fact, {
      stage: 'READY',
      exportId: fact.exportId,
      storageRef: stored.storageRef,
      byteLength: stored.byteLength,
    });
    if (done.raced) {
      return this.replayedResult(done.outcome, fact.exportId);
    }
    return Object.freeze({
      kind: 'COMPLETED' as const,
      storageRef: stored.storageRef,
      byteLength: stored.byteLength,
    });
  }

  private async declareFailed(
    fact: ExportGenerationTurnFact,
    stage: 'SOURCE_FACTS' | 'RENDER' | 'STORAGE_DECLINED',
    label: string,
  ): Promise<ExportGenerationTurnOutcome> {
    const report = await this.exportService.reportCompletion({
      exportId: fact.exportId,
      outcome: 'FAILED',
    });
    const outcomeStage =
      report.ok === true ? `FAILED:${stage}` : `FAILED_REPORT_REFUSED:${stage}`;
    const written = await this.recordTurnOutcome(fact, {
      stage: outcomeStage,
      exportId: fact.exportId,
      label,
    });
    if (written.raced) {
      return this.replayedResult(written.outcome, fact.exportId);
    }
    return Object.freeze(
      report.ok === true
        ? { kind: 'FAILED' as const, stage, label }
        : { kind: 'FAILED_UNREPORTED' as const, stage, label },
    );
  }

  private async recordTurnOutcome(
    fact: ExportGenerationTurnFact,
    stageFact: ExportGenerationStageFact,
  ): Promise<{ raced: boolean; outcome: string | null }> {
    const payload = JSON.stringify(stageFact);
    this.requireBoundOutcome(payload, fact.exportId);
    const write = await this.repository.writeInboxOutcome({
      id: this.policy.composeInboxReceiptId(
        EXPORT_GENERATION_CONSUMER,
        fact.eventId,
      ),
      consumer: EXPORT_GENERATION_CONSUMER,
      eventId: fact.eventId,
      processedAt: fact.processedAt,
      outcome: payload,
    });
    if (write.created === false) {
      return { raced: true, outcome: write.outcome };
    }
    if (write.created !== true || write.outcome !== null) {
      throw new Error('export-generation-receipt-write-corrupt');
    }
    return { raced: false, outcome: null };
  }

  private replayedResult(
    outcome: string | null,
    exportId: string,
  ): ExportGenerationTurnOutcome {
    if (outcome === null) {
      throw new Error('export-generation-receipt-outcome-missing');
    }
    this.requireBoundOutcome(outcome, exportId);
    return Object.freeze({
      kind: 'REPLAYED' as const,
      outcome,
      processedAt: null,
    });
  }

  private requireBoundOutcome(outcome: string, exportId: string): void {
    const invalid = 'export-generation-receipt-identity-mismatch';
    if (typeof outcome !== 'string') throw new Error(invalid);
    let parsed: unknown;
    try {
      parsed = JSON.parse(outcome);
    } catch {
      throw new Error(invalid);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(invalid);
    }
    const fact = parsed as Record<string, unknown>;
    if (fact.exportId !== exportId || typeof fact.stage !== 'string') {
      throw new Error(invalid);
    }
    const keys = Object.keys(fact);
    const exactly = (...expected: string[]) =>
      keys.length === expected.length &&
      expected.every((key) => Object.hasOwn(fact, key));
    const validArtifact =
      typeof fact.storageRef === 'string' &&
      fact.storageRef.trim() !== '' &&
      typeof fact.byteLength === 'number' &&
      Number.isSafeInteger(fact.byteLength) &&
      fact.byteLength > 0;
    const refusalLabels = [
      'EXPORT_FACTS_REQUIRED',
      'EXPORT_NOT_FOUND',
      'MEETING_NOT_FOUND',
      'EXPORT_STATUS_CONFLICT',
      'INVALID_EXPORT_FORMAT',
      'INVALID_EXPORT_KIND',
      'GENERAL_EXPORT_REJECTED',
      'EXPORTER_NOT_AUTHORIZED',
      'IDEMPOTENCY_KEY_REQUIRED',
      'DECISION_FACTS_REQUIRED',
      'SOURCE_ITEMS_REQUIRED',
      'UNKNOWN_ITEM_STATUS',
      'REJECTED_ITEM_NOT_EXPORTABLE',
    ];
    const validRefusal =
      typeof fact.label === 'string' && refusalLabels.includes(fact.label);
    switch (fact.stage) {
      case 'READY':
        if (
          exactly('stage', 'exportId', 'storageRef', 'byteLength') &&
          validArtifact
        )
          return;
        break;
      case 'REPORT_REFUSED':
        if (
          exactly('stage', 'exportId', 'label', 'storageRef', 'byteLength') &&
          validArtifact &&
          validRefusal
        )
          return;
        break;
      case 'CLAIM_REFUSED':
        if (exactly('stage', 'exportId', 'label') && validRefusal) return;
        break;
      case 'UNRESOLVED_STORAGE':
        if (exactly('stage', 'exportId')) return;
        break;
      case 'FAILED:SOURCE_FACTS':
      case 'FAILED_REPORT_REFUSED:SOURCE_FACTS':
        if (
          exactly('stage', 'exportId', 'label') &&
          (fact.label === 'EXPORT_CONTENT_MISSING' ||
            fact.label === 'SOURCE_KIND_UNMAPPABLE')
        )
          return;
        break;
      case 'FAILED:RENDER':
      case 'FAILED_REPORT_REFUSED:RENDER':
        if (
          exactly('stage', 'exportId', 'label') &&
          fact.label === 'EXPORT_RENDER_FAILED'
        )
          return;
        break;
      case 'FAILED:STORAGE_DECLINED':
      case 'FAILED_REPORT_REFUSED:STORAGE_DECLINED':
        if (
          exactly('stage', 'exportId', 'label') &&
          fact.label === 'EXPORT_STORAGE_DECLINED'
        )
          return;
        break;
    }
    throw new Error(invalid);
  }
}
