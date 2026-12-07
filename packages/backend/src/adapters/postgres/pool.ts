import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { Pool } from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_DATABASE_URL =
  'postgres://interlock:interlock@localhost:5432/bay_interlock';

export function createPgPool(databaseUrl?: string): Pool {
  if (!databaseUrl && !process.env.DATABASE_URL) {
    dotenv.config({ path: path.resolve(__dirname, '../../../../../.env') });
    dotenv.config();
  }
  return new Pool({
    connectionString:
      databaseUrl ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
    max: 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}
