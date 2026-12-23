import { Pool } from "pg";

declare global {
  // eslint-disable-next-line no-var
  var __twiggyPgPool: Pool | undefined;
}

function createPool(): Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not configured.");
  }

  return new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
  });
}

export function getPool(): Pool {
  if (!globalThis.__twiggyPgPool) {
    globalThis.__twiggyPgPool = createPool();
  }
  return globalThis.__twiggyPgPool;
}
