import {
  createPrismaSqlRunner,
  type MeetwiseSqlRunner,
  DatabaseModule,
  PrismaService,
} from '@meetwise/infrastructure/database';
import { MailModule, MailService } from '@meetwise/infrastructure/mail';
import type { WorkerBindingFactory } from '../../../../libs/meetings/src/infrastructure/nest/worker-composition.module';
import type { Phase7RuntimeConfig } from '../../../../libs/meetings/src/infrastructure/nest/phase7-runtime-config';
import {
  composePhase7Analysis,
  buildPhase7ReviewBindings,
  buildPhase7TranscriptExportBindings,
} from '../../../../libs/meetings/src/infrastructure/nest/phase7-composition';
import { TranscriptEnvelope } from '../../../../libs/meetings/src/infrastructure/transcript-envelope';
import { TranscriptFileKeys } from '../../../../libs/meetings/src/infrastructure/transcript-file-keys';
import {
  BoundIssueProviderRegistry,
  type IssueRouteBinding,
} from '../../../../libs/external-actions/src/infrastructure/bound-issue-provider';
import { ProtectedExecutionAdmission } from '../../../../libs/external-actions/src/infrastructure/protected-execution-admission';
import { Phase7ExecutionContentPolicy } from '../../../../libs/external-actions/src/infrastructure/phase7-execution-policy';
import type { TranscriptWorkerConfig } from '../transcript-worker.module';
import type { ProtectedTranscriptWorkerModuleConfig } from '../../../../libs/meetings/src/infrastructure/nest/protected-transcript-export.module';
import type { InitialAnalysisBindings } from '../../../../libs/meetings/src/infrastructure/nest/initial-analysis.module';
import type { AnalysisWorkerBindings } from '../../../../libs/meetings/src/infrastructure/nest/analysis-execution.module';
import type { ExternalExecutionWorkerBindings } from '../../../../libs/external-actions/src/infrastructure/nest/external-execution.module';
import type { SmtpWireEnvelope } from '../../../../libs/meetings/src/infrastructure/notification/nodemailer-smtp-delivery-provider';
import {
  NotificationDeliveryQueueModule,
  type NotificationDeliveryQueueConfig,
} from '../../../../libs/meetings/src/infrastructure/nest/notification-delivery-queue.module';
import { PostgresVexaCapturePolicy } from '../../../../libs/meetings/src/infrastructure/capture/postgres-vexa-capture-policy';
import { PostgresVexaCaptureRuntime } from '../../../../libs/meetings/src/infrastructure/capture/postgres-vexa-capture-runtime';
import { VexaCompletedCaptureImporter } from '../../../../libs/meetings/src/infrastructure/capture/vexa-completed-capture-importer';
import type { VexaCompletedCaptureBindings } from '../../../../libs/meetings/src/infrastructure/nest/vexa-completed-capture.module';
import type { VexaCaptureWorkerBindings } from '../../../../libs/meetings/src/infrastructure/nest/vexa-capture-worker.module';

type NotificationQueueOptions = Parameters<
  typeof NotificationDeliveryQueueModule.registerAsync
>[0];

export interface WorkerPhase7Factories {
  readonly transcript: WorkerBindingFactory<TranscriptWorkerConfig>;
  readonly protectedExport: WorkerBindingFactory<ProtectedTranscriptWorkerModuleConfig>;
  readonly notification: NotificationQueueOptions;
  readonly initialAnalysis: WorkerBindingFactory<InitialAnalysisBindings>;
  readonly analysisExecution: WorkerBindingFactory<AnalysisWorkerBindings>;
  readonly externalExecution: WorkerBindingFactory<ExternalExecutionWorkerBindings>;
}

interface WorkerPhase7Core {
  readonly runner: MeetwiseSqlRunner;
  readonly analysis: ReturnType<typeof composePhase7Analysis>;
  readonly review: ReturnType<typeof buildPhase7ReviewBindings>;
  readonly exportBindings: ReturnType<
    typeof buildPhase7TranscriptExportBindings
  >;
  readonly executionAdmission: ProtectedExecutionAdmission;
  readonly providers: BoundIssueProviderRegistry;
}

// A single validated snapshot is shared by every worker feature. The cache is
// per Prisma instance, so a restarting process rebuilds everything once.
const coreCache = new WeakMap<
  PrismaService,
  Map<Phase7RuntimeConfig, WorkerPhase7Core>
>();

function providerBinding(
  route: Phase7RuntimeConfig['secrets']['providerRoutes'][number],
): IssueRouteBinding {
  const shared = {
    token: route.token,
    targetKey: route.targetKey,
    correlationKey: Buffer.from(route.correlationKey),
    timeoutMs: route.timeoutMs,
    maxRequestBytes: route.maxRequestBytes,
    maxResponseBytes: route.maxResponseBytes,
    creatorId: route.creatorId,
  };
  if (route.destination === 'github') {
    return {
      routeId: route.routeId,
      connectionId: route.connectionId,
      departmentId: route.departmentId,
      config: {
        ...shared,
        destination: 'github',
        apiVersion: route.apiVersion ?? '',
      },
    };
  }
  return {
    routeId: route.routeId,
    connectionId: route.connectionId,
    departmentId: route.departmentId,
    config: {
      ...shared,
      destination: 'jira',
      site: route.site ?? '',
      email: route.email ?? '',
      issueTypeId: route.issueTypeId ?? '',
    },
  };
}

function buildCore(
  config: Phase7RuntimeConfig,
  prisma: PrismaService,
  transport: typeof fetch,
): WorkerPhase7Core {
  const runner = createPrismaSqlRunner(prisma);
  const analysis = composePhase7Analysis(config, runner, transport);
  const review = buildPhase7ReviewBindings(config, runner);
  const exportBindings = buildPhase7TranscriptExportBindings(config, runner);
  const providers = new BoundIssueProviderRegistry(
    config.secrets.providerRoutes.map(providerBinding),
    transport,
  );
  const executionAdmission = new ProtectedExecutionAdmission(
    review.content,
    new Phase7ExecutionContentPolicy(providers),
  );
  return Object.freeze({
    runner,
    analysis,
    review,
    exportBindings,
    executionAdmission,
    providers,
  });
}

function coreFor(
  config: Phase7RuntimeConfig,
  prisma: PrismaService,
  transport: typeof fetch,
): WorkerPhase7Core {
  let byConfig = coreCache.get(prisma);
  if (!byConfig) {
    byConfig = new Map<Phase7RuntimeConfig, WorkerPhase7Core>();
    coreCache.set(prisma, byConfig);
  }
  const existing = byConfig.get(config);
  if (existing) return existing;
  const core = buildCore(config, prisma, transport);
  byConfig.set(config, core);
  return core;
}

// The transcript keyring file is validated at startup, not after dequeue.
function transcriptEncryption(config: Phase7RuntimeConfig): TranscriptEnvelope {
  const keys = new TranscriptFileKeys(() => config.transcriptKeyringFile);
  keys.activeVersion();
  return new TranscriptEnvelope(keys);
}

export interface WorkerVexaFactories {
  readonly captureLifecycle: WorkerBindingFactory<VexaCaptureWorkerBindings>;
  readonly completedImport: WorkerBindingFactory<VexaCompletedCaptureBindings>;
}

export function buildWorkerVexaFactories(
  config: Phase7RuntimeConfig,
  transport: typeof fetch = fetch,
): WorkerVexaFactories | null {
  if (config?.role !== 'worker')
    throw new Error('phase7-worker-runtime-config-invalid');
  const vexa = config.secrets.vexa;
  if (!vexa) return null;
  const database = {
    imports: [DatabaseModule],
    inject: [PrismaService],
  };
  const policy = new PostgresVexaCapturePolicy();
  type RuntimeBundle = {
    runner: ReturnType<typeof createPrismaSqlRunner>;
    entries: {
      conn: (typeof vexa.connections)[number];
      runtime: PostgresVexaCaptureRuntime;
    }[];
  };
  const runtimeCache = new WeakMap<PrismaService, RuntimeBundle>();
  const buildRuntimes = (prisma: PrismaService): RuntimeBundle => {
    const existing = runtimeCache.get(prisma);
    if (existing) return existing;
    const runner = createPrismaSqlRunner(prisma);
    const created: RuntimeBundle = {
      runner,
      entries: vexa.connections.map((conn) => ({
        conn,
        runtime: new PostgresVexaCaptureRuntime(
          runner,
          conn.connectionId,
          {
            baseUrl: conn.baseUrl,
            botToken: conn.botToken,
            transcriptToken: conn.transcriptToken,
            botName: conn.botName,
            timeoutMs: conn.timeoutMs,
            maxResponseBytes: conn.maxResponseBytes,
            maxSegments: conn.maxSegments,
            maxTranscriptTextBytes: conn.maxTranscriptTextBytes,
          },
          policy,
          transport,
        ),
      })),
    };
    runtimeCache.set(prisma, created);
    return created;
  };

  return Object.freeze({
    captureLifecycle: {
      ...database,
      useFactory: (prisma: PrismaService): VexaCaptureWorkerBindings => {
        const { runner, entries } = buildRuntimes(prisma);
        return {
          runner,
          defaultConnectionId: vexa.defaultConnectionId,
          connections: entries.map(({ conn, runtime }) => ({
            connectionId: conn.connectionId,
            runtime,
          })),
          pageSize: config.vexaDispatch.pageSize,
          intervalMs: config.vexaDispatch.intervalMs,
        };
      },
    },
    completedImport: {
      ...database,
      useFactory: (prisma: PrismaService): VexaCompletedCaptureBindings => {
        const { runner, entries } = buildRuntimes(prisma);
        const encryption = transcriptEncryption(config);
        return {
          runner,
          connections: entries.map(({ conn, runtime }) => ({
            connectionId: conn.connectionId,
            importer: new VexaCompletedCaptureImporter(
              prisma,
              runtime,
              encryption,
              conn.connectionId,
              policy,
              config.secrets.commitmentKey,
              conn.maxSegments,
              conn.maxTranscriptTextBytes,
            ),
          })),
          pageSize: config.vexaDispatch.pageSize,
          intervalMs: config.vexaDispatch.intervalMs,
        };
      },
    },
  });
}
export function buildWorkerPhase7Factories(
  config: Phase7RuntimeConfig,
  transport: typeof fetch = fetch,
): WorkerPhase7Factories {
  if (config?.role !== 'worker')
    throw new Error('phase7-worker-runtime-config-invalid');
  const database = {
    imports: [DatabaseModule],
    inject: [PrismaService],
  };
  const notificationOptions = {
    imports: [DatabaseModule, MailModule],
    inject: [PrismaService, MailService],
  };
  const notification: NotificationQueueOptions = {
    ...notificationOptions,
    useFactory: (
      prisma: PrismaService,
      mail: MailService,
    ): NotificationDeliveryQueueConfig => ({
      runner: createPrismaSqlRunner(prisma),
      transporter: {
        sendMail: (envelope: SmtpWireEnvelope) => mail.sendEnvelope(envelope),
      },
      fromAddress: config.notificationFromAddress,
      retryPolicy: config.notificationRetry,
      dispatch: config.notificationDispatch ?? undefined,
    }),
    dispatch: config.notificationDispatch ?? undefined,
    notificationChannels: config.notificationChannels,
  };
  return Object.freeze({
    transcript: {
      ...database,
      useFactory: (prisma: PrismaService): TranscriptWorkerConfig => ({
        database: prisma,
        encryption: transcriptEncryption(config),
        intervalMs: config.transcriptIntervalMs,
      }),
    },
    protectedExport: {
      ...database,
      useFactory: (
        prisma: PrismaService,
      ): ProtectedTranscriptWorkerModuleConfig => ({
        ...coreFor(config, prisma, transport).exportBindings,
        dispatch: {
          pageSize: config.protectedExport.pageSize,
          intervalMs: config.protectedExport.intervalMs,
        },
      }),
    },
    notification,
    initialAnalysis: {
      ...database,
      useFactory: (prisma: PrismaService): InitialAnalysisBindings => ({
        runner: createPrismaSqlRunner(prisma),
        admission: coreFor(config, prisma, transport).analysis.initialAnalysis
          .admission,
        dispatch: {
          pageSize: config.initialAnalysis.pageSize,
          intervalMs: config.initialAnalysis.intervalMs,
        },
      }),
    },
    analysisExecution: {
      ...database,
      useFactory: (prisma: PrismaService): AnalysisWorkerBindings => ({
        ...coreFor(config, prisma, transport).analysis.analysisExecution,
        dispatch: {
          pageSize: config.analysisExecution.pageSize,
          intervalMs: config.analysisExecution.intervalMs,
        },
      }),
    },
    externalExecution: {
      ...database,
      useFactory: (prisma: PrismaService): ExternalExecutionWorkerBindings => {
        const core = coreFor(config, prisma, transport);
        return {
          runner: createPrismaSqlRunner(prisma),
          admission: core.executionAdmission,
          providers: core.providers,
          leaseSeconds: config.externalExecution.leaseSeconds,
          maxAttempts: config.externalExecution.maxAttempts,
          dispatch: {
            pageSize: config.externalExecution.pageSize,
            intervalMs: config.externalExecution.intervalMs,
            reconcileUnknown: config.externalExecution.reconcileUnknown,
          },
        };
      },
    },
  });
}
