import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  PostgresJunctionRepository,
  createPgPool,
  ensureDefaultJunction,
  runMigrations,
} from './adapters/postgres/index.js';
import { JunctionService } from './application/index.js';
import { buildApp } from './transport/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
dotenv.config();

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 3001);
  const host = process.env.HOST ?? '0.0.0.0';
  const corsOrigin = process.env.CORS_ORIGIN ?? 'http://localhost:5173';

  const pool = createPgPool(process.env.DATABASE_URL);
  await runMigrations(pool);
  await ensureDefaultJunction(pool);

  const repository = new PostgresJunctionRepository(pool);
  const service = new JunctionService({ repository });

  const { app } = await buildApp({
    service,
    corsOrigin,
    logger: true,
  });

  const recovered = await service.initialize();
  app.log.info(
    { junctions: recovered.map((j) => ({ id: j.id, mode: j.mode, phase: j.phase })) },
    'JunctionService initialized with crash-recovery reconciliation',
  );

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down gracefully');
    service.shutdown();
    await app.close();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port, host });
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
