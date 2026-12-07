import { Pool } from 'pg';

export const DEFAULT_DATABASE_URL =
  'postgres://interlock:interlock@localhost:5432/bay_interlock';

export function createPgPool(databaseUrl?: string): Pool {
  return new Pool({
    connectionString:
      databaseUrl ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
    max: 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}
