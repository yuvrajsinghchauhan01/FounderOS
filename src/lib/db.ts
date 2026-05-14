import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL environment variable is required');
}

/**
 * PostgreSQL connection pool.
 * Reads DATABASE_URL from the environment.
 * Configured for the pilot scale (10–20 founders) with conservative pool sizing.
 */
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  ssl:
    process.env.NODE_ENV === 'production'
      ? { rejectUnauthorized: true }
      : false,
});

pool.on('error', (err) => {
  // Log unexpected errors on idle clients
  // eslint-disable-next-line no-console
  console.error('Unexpected PostgreSQL pool error:', err);
});

/**
 * Execute a parameterised query against the pool.
 */
export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[],
): Promise<QueryResult<T>> {
  return pool.query<T>(text, params);
}

/**
 * Acquire a client from the pool for use in a transaction.
 * Callers are responsible for calling `client.release()` when done.
 */
export async function getClient(): Promise<PoolClient> {
  return pool.connect();
}

/**
 * Run a callback inside a database transaction.
 * Automatically commits on success and rolls back on error.
 */
export async function withTransaction<T>(
  callback: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Gracefully close all pool connections.
 * Call during application shutdown.
 */
export async function closePool(): Promise<void> {
  await pool.end();
}

export default pool;
