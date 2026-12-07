import {
  ConflictException,
  Controller,
  HttpCode,
  Inject,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { DynamicModule, RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import type { WorkerBindingFactory } from '../../../../../libs/meetings/src/infrastructure/nest/worker-composition.module';
import type { PostgresVexaCompletionAttestation } from '../../../../../libs/meetings/src/infrastructure/capture/postgres-vexa-completion-attestation';

export interface VexaCompletionWebhookConfig {
  readonly connections: readonly Readonly<{
    connectionId: string;
    receiver: Pick<PostgresVexaCompletionAttestation, 'accept'>;
  }>[];
}
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const TOKEN = Symbol('meetwise.vexa-completion-webhook.registry');
function bind(config: VexaCompletionWebhookConfig) {
  if (
    !config ||
    !Array.isArray(config.connections) ||
    !config.connections.length ||
    config.connections.length > 1000
  )
    throw new Error('vexa-webhook-bindings-invalid');
  const registry = new Map<
    string,
    Pick<PostgresVexaCompletionAttestation, 'accept'>
  >();
  const connections: VexaCompletionWebhookConfig['connections'] =
    config.connections;
  for (const connection of connections) {
    if (
      !connection ||
      !UUID.test(connection.connectionId) ||
      registry.has(connection.connectionId) ||
      typeof connection.receiver?.accept !== 'function'
    )
      throw new Error('vexa-webhook-bindings-invalid');
    registry.set(connection.connectionId, connection.receiver);
  }
  return registry;
}
type Registry = ReturnType<typeof bind>;

@Controller('webhooks/vexa')
export class VexaCompletionWebhookController {
  constructor(@Inject(TOKEN) private readonly registry: Registry) {}

  @Post(':connectionId')
  @HttpCode(204)
  async accept(
    @Param('connectionId', new ParseUUIDPipe()) connectionId: string,
    @Req() request: RawBodyRequest<Request>,
  ): Promise<void> {
    const receiver = this.registry.get(connectionId);
    if (!receiver) throw new NotFoundException();
    // A raw-body-enabled Nest instance is mandatory. Never reserialize the
    // parsed JSON, trust a user cookie, or use legacy Bearer authentication.
    if (!Buffer.isBuffer(request.rawBody) || !request.is('application/json'))
      throw new UnauthorizedException('Webhook verification failed');
    let result;
    try {
      result = await receiver.accept(
        request.rawBody,
        request.headers['x-webhook-signature'],
        request.headers['x-webhook-timestamp'],
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'vexa-completion-attestation-conflict'
      )
        throw new ConflictException('Webhook event conflict');
      throw new ServiceUnavailableException('Webhook receipt unavailable');
    }
    switch (result) {
      case 'REJECTED':
        throw new UnauthorizedException('Webhook verification failed');
      case 'DEFER':
        throw new ServiceUnavailableException('Webhook receipt unavailable');
      case 'RECORDED':
      case 'REPLAYED':
      case 'IGNORED':
        return;
      default:
        throw new ServiceUnavailableException('Webhook receipt unavailable');
    }
  }
}

@Module({})
export class VexaCompletionWebhooksModule {
  static registerAsync(
    options: WorkerBindingFactory<VexaCompletionWebhookConfig>,
  ): DynamicModule {
    const configToken = Symbol('meetwise.vexa-completion-webhook.config');
    return {
      module: VexaCompletionWebhooksModule,
      imports: options.imports ?? [],
      controllers: [VexaCompletionWebhookController],
      providers: [
        {
          provide: configToken,
          inject: options.inject ?? [],
          useFactory: options.useFactory,
        },
        { provide: TOKEN, inject: [configToken], useFactory: bind },
      ],
    };
  }
}
