/**
 * Postgres connection layer.
 *
 * Deliberately narrower than the sister project's: statements are written with
 * native `$1` placeholders and go to `pg` unchanged. That repo rewrites `?` to
 * `$n` through a `toPg` helper, which is a SQLite carry-over from before its
 * own port -- and a rewriter that has to skip string literals and `::` casts is
 * a parser nobody asked for sitting between every query and the database.
 *
 * `all` / `get` / `run` / `exec` / `tx` are the whole surface. Everything
 * scoped to an organization carries `where org_id = $1` at the call site; there
 * is no row-level-security layer to forget to enable.
 */
import pg from 'pg'

const { Pool, types } = pg

// node-pg returns BIGINT (oid 20) as a string to protect precision past 2^53.
// The only bigints this schema holds are config version numbers and counts,
// all far inside the safe range, and the calling code compares them as
// numbers -- where a string would make `v > 3` a lexicographic surprise.
types.setTypeParser(20, (v) => Number(v))

export interface DB {
  /** Every row. */
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
  /** The first row, or undefined. */
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>
  /** Execute for effect; resolves to the number of rows affected. */
  run(sql: string, params?: unknown[]): Promise<number>
  /** Execute SQL verbatim, no parameters -- hand-written DDL (migrations). */
  exec(sql: string): Promise<void>
  /**
   * Run `fn` inside a transaction on one dedicated connection. A nested call
   * reuses the enclosing transaction rather than deadlocking on a second
   * checkout, so a function that transacts stays callable from inside another.
   */
  tx<T>(fn: (db: DB) => Promise<T>): Promise<T>
}

class PoolDb implements DB {
  constructor(private pool: pg.Pool) {}

  async all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.pool.query(sql, params)).rows as T[]
  }
  async get<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return (await this.pool.query(sql, params)).rows[0] as T | undefined
  }
  async run(sql: string, params: unknown[] = []): Promise<number> {
    return (await this.pool.query(sql, params)).rowCount ?? 0
  }
  async exec(sql: string): Promise<void> {
    await this.pool.query(sql)
  }
  async tx<T>(fn: (db: DB) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    const scoped = new ClientDb(client)
    try {
      await client.query('BEGIN')
      const out = await fn(scoped)
      await client.query('COMMIT')
      return out
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }
}

class ClientDb implements DB {
  constructor(private client: pg.PoolClient) {}

  async all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.client.query(sql, params)).rows as T[]
  }
  async get<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return (await this.client.query(sql, params)).rows[0] as T | undefined
  }
  async run(sql: string, params: unknown[] = []): Promise<number> {
    return (await this.client.query(sql, params)).rowCount ?? 0
  }
  async exec(sql: string): Promise<void> {
    await this.client.query(sql)
  }
  /** Already inside a transaction -- run inline so nesting is a no-op. */
  async tx<T>(fn: (db: DB) => Promise<T>): Promise<T> {
    return fn(this)
  }
}

export interface PgHandle extends DB {
  pool: pg.Pool
  close(): Promise<void>
  /**
   * Serialize a critical section deployment-wide on `key`, with a session
   * scoped Postgres advisory lock held on a connection of its own.
   *
   * Its own pool, not the query pool: a session-scoped lock holds a connection
   * for the whole critical section, and taking that from the query pool would
   * remove a connection from circulation for as long as the work runs. The
   * work inside is queries, so the two pools must be separable or a busy
   * moment deadlocks with no blocked lock to point at.
   */
  withAdvisoryLock<T>(key: string, fn: (db: DB) => Promise<T>): Promise<T>
}

export function openDb(connectionString: string, opts?: { max?: number; schema?: string }): PgHandle {
  const poolOpts = {
    connectionString,
    // Set on the connection rather than by a `SET` statement: every pooled
    // connection needs it, and a `SET` applies only to whichever one ran it.
    // The test harness uses this to isolate each file in its own schema.
    ...(opts?.schema ? { options: `-c search_path=${opts.schema}` } : {}),
  }
  const pool = new Pool({ ...poolOpts, max: opts?.max ?? 10 })
  const lockPool = new Pool({ ...poolOpts, max: 4 })
  const db = new PoolDb(pool)
  return {
    pool,
    all: db.all.bind(db),
    get: db.get.bind(db),
    run: db.run.bind(db),
    exec: db.exec.bind(db),
    tx: db.tx.bind(db),
    close: async () => {
      await Promise.all([pool.end(), lockPool.end()])
    },
    async withAdvisoryLock(key, fn) {
      const client = await lockPool.connect()
      try {
        await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key])
        try {
          return await fn(db)
        } finally {
          await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]).catch(() => {})
        }
      } finally {
        client.release()
      }
    },
  }
}
