import {
  auditHistoryQuerySchema,
  controllerAckSchema,
  controllerSimModeSchema,
  createJunctionSchema,
  operatorCommandSchema,
  telemetryEventSchema,
} from '@interlock/shared';
import type { FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import {
  DuplicateJunctionError,
  JunctionNotFoundError,
} from '../adapters/postgres/repository.js';
import { CommandRejectedError, type JunctionService } from '../application/index.js';
import type { SseBroadcaster } from './sseBroadcaster.js';

function parseOrThrow<T>(
  schema: { safeParse: (data: unknown) => { success: true; data: T } | { success: false; error: ZodError } },
  payload: unknown,
): T {
  const result = schema.safeParse(payload);
  if (!result.success) {
    const err = new ValidationError(result.error);
    throw err;
  }
  return result.data;
}

export class ValidationError extends Error {
  constructor(public readonly zodError: ZodError) {
    super('Validation failed');
    this.name = 'ValidationError';
  }
}

export function registerRoutes(
  app: FastifyInstance,
  service: JunctionService,
  broadcaster: SseBroadcaster,
  corsOrigin: string,
): void {
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ValidationError) {
      return reply.status(400).send({
        error: 'VALIDATION_ERROR',
        message: 'Malformed request payload or query parameters',
        issues: err.zodError.issues,
      });
    }
    if (err instanceof JunctionNotFoundError) {
      return reply.status(404).send({
        error: 'NOT_FOUND',
        message: err.message,
      });
    }
    if (err instanceof DuplicateJunctionError) {
      return reply.status(409).send({
        error: 'DUPLICATE_JUNCTION',
        message: err.message,
      });
    }
    if (err instanceof CommandRejectedError) {
      return reply.status(err.statusCode).send({
        error: 'COMMAND_REJECTED',
        message: err.message,
      });
    }

    app.log.error(err);
    return reply.status(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: err instanceof Error ? err.message : 'Unexpected server error',
    });
  });

  app.get('/api/health', async () => {
    return { status: 'ok', timestampMs: Date.now() };
  });

  app.get('/api/junctions', async () => {
    const junctions = await service.listJunctions();
    return { junctions };
  });

  app.post('/api/junctions', async (req, reply) => {
    const input = parseOrThrow(createJunctionSchema, req.body);
    const junction = await service.createJunction(input);
    return reply.status(201).send({ junction });
  });

  app.get<{ Params: { id: string } }>('/api/junctions/:id', async (req) => {
    const junction = await service.getJunction(req.params.id);
    return { junction };
  });

  app.post('/api/telemetry/events', async (req) => {
    const input = parseOrThrow(telemetryEventSchema, req.body);
    return service.ingestTelemetry(input);
  });

  app.post<{ Params: { id: string } }>(
    '/api/junctions/:id/commands',
    async (req) => {
      const input = parseOrThrow(operatorCommandSchema, req.body);
      return service.executeOperatorCommand(req.params.id, input);
    },
  );

  app.post('/api/controller/ack', async (req, reply) => {
    const input = parseOrThrow(controllerAckSchema, req.body);
    const result = await service.handleControllerAck(input);
    const statusCode = result.status === 'SCHEDULED_DELAYED' ? 202 : 200;
    return reply.status(statusCode).send(result);
  });

  app.post('/api/controller/mode', async (req) => {
    const input = parseOrThrow(controllerSimModeSchema, req.body);
    const junction = await service.setControllerSimMode(input);
    return { junction };
  });

  app.get<{ Params: { id: string } }>(
    '/api/junctions/:id/history',
    async (req) => {
      const query = parseOrThrow(auditHistoryQuerySchema, req.query ?? {});
      const { items, total } = await service.getAuditHistory(req.params.id, query);
      return {
        items,
        total,
        limit: query.limit,
        offset: query.offset,
      };
    },
  );

  app.get('/api/events/stream', async (req, reply) => {
    const junctions = await service.listJunctions();
    const requestOrigin = req.headers.origin;
    const allowOrigin =
      corsOrigin === '*'
        ? '*'
        : requestOrigin && corsOrigin.split(',').map((s) => s.trim()).includes(requestOrigin)
          ? requestOrigin
          : corsOrigin.split(',')[0]?.trim() || '*';

    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': allowOrigin,
    });

    const removeClient = broadcaster.addClient(reply.raw, junctions);
    req.raw.on('close', () => {
      removeClient();
    });
  });
}
