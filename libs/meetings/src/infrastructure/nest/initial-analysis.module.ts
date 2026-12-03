import { Logger, Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import {
  PostgresInitialAnalysisStore,
  type InitialAnalysisAdmission,
} from '../analysis/postgres-initial-analysis.store';
import {
  InitialAnalysisPump,
  type InitialAnalysisPumpConfig,
} from '../analysis/initial-analysis-pump';
import type { AnalysisRunSqlRunner } from '../analysis/postgres-analysis-run-lease.store';
import type { WorkerBindingFactory } from './worker-composition.module';

export interface InitialAnalysisBindings {
  readonly runner: AnalysisRunSqlRunner;
  readonly admission: InitialAnalysisAdmission;
  readonly dispatch?: InitialAnalysisPumpConfig;
}

// Admission and cadence are explicit. This module does not invoke a model
// provider, infer content permission, or select a model or template.
@Module({})
export class InitialAnalysisModule {
  static registerAsync(
    options: WorkerBindingFactory<InitialAnalysisBindings>,
  ): DynamicModule {
    const token = Symbol('meetwise.initial-analysis.bindings');
    return {
      module: InitialAnalysisModule,
      imports: options.imports ?? [],
      providers: [
        {
          provide: token,
          useFactory: options.useFactory,
          inject: options.inject ?? [],
        },
        {
          provide: PostgresInitialAnalysisStore,
          inject: [token],
          useFactory: (config: InitialAnalysisBindings) =>
            new PostgresInitialAnalysisStore(config.runner, config.admission),
        },
        {
          provide: InitialAnalysisPump,
          inject: [token, PostgresInitialAnalysisStore],
          useFactory: (
            config: InitialAnalysisBindings,
            store: PostgresInitialAnalysisStore,
          ) => {
            if (!config.dispatch) return Object.freeze({});
            const logger = new Logger(InitialAnalysisPump.name);
            return new InitialAnalysisPump(
              config.runner,
              store,
              config.dispatch,
              () => logger.error('Initial analysis admission unavailable'),
            );
          },
        },
      ],
      exports: [PostgresInitialAnalysisStore],
    };
  }
}
