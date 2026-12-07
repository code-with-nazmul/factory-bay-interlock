import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import type { JunctionService } from '../application/index.js';
import { registerRoutes } from './routes.js';
import { SseBroadcaster } from './sseBroadcaster.js';

export interface BuildAppOptions {
  service: JunctionService;
  corsOrigin?: string;
  logger?: boolean;
}

export async function buildApp(options: BuildAppOptions): Promise<{
  app: FastifyInstance;
  broadcaster: SseBroadcaster;
}> {
  const corsOrigin = options.corsOrigin ?? process.env.CORS_ORIGIN ?? 'http://localhost:5173';
  const app = Fastify({
    logger: options.logger ?? false,
  });

  await app.register(cors, {
    origin: corsOrigin === '*' ? true : corsOrigin.split(',').map((s) => s.trim()),
    methods: ['GET', 'POST', 'OPTIONS'],
  });

  const broadcaster = new SseBroadcaster();
  const unsubscribe = options.service.subscribeUpdates((junction, latestAudit) => {
    broadcaster.broadcastJunctionUpdate(junction, latestAudit);
  });

  registerRoutes(app, options.service, broadcaster, corsOrigin);

  app.addHook('onClose', async () => {
    unsubscribe();
    broadcaster.closeAll();
  });

  return { app, broadcaster };
}
