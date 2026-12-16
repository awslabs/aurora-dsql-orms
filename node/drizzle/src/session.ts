import { Pool, type PoolClient } from "pg";
import { sql, type SQL } from "drizzle-orm";
import type {
  RelationalSchemaConfig,
  TablesRelationalConfig,
} from "drizzle-orm";
import {
  PgDialect,
  type PgSession,
  type PgTransactionConfig,
} from "drizzle-orm/pg-core";
import {
  NodePgSession,
  NodePgTransaction,
  type NodePgClient,
  type NodePgSessionOptions,
} from "drizzle-orm/node-postgres";
import {
  type AwsDsqlRetryConfig,
  isDsqlRetryableError,
  withRetry,
} from "./retry";

/**
 * Build the trailing clause of a `BEGIN` for a Drizzle `PgTransactionConfig`
 * (e.g. `isolation level serializable read only`). Mirrors what the built-in
 * node-postgres transaction emits; kept here because the base helper is
 * internal-only and not part of Drizzle's public API.
 */
function buildTransactionConfigSQL(
  config: PgTransactionConfig | undefined,
): SQL | undefined {
  if (!config) {
    return undefined;
  }
  const chunks: string[] = [];
  if (config.isolationLevel) {
    chunks.push(`isolation level ${config.isolationLevel}`);
  }
  if (config.accessMode) {
    chunks.push(config.accessMode);
  }
  if (typeof config.deferrable === "boolean") {
    chunks.push(config.deferrable ? "deferrable" : "not deferrable");
  }
  return chunks.length ? sql.raw(chunks.join(" ")) : undefined;
}

/**
 * A node-postgres session that runs transactions through `AwsDsqlTransaction`
 * and adds {@link transactionWithRetry} for Aurora DSQL optimistic-concurrency
 * retries.
 *
 * Only transaction handling is overridden; query preparation, the temporal/
 * array type parsing, and result mapping are inherited from `NodePgSession`.
 */
export class AwsDsqlSession<
  TFullSchema extends Record<string, unknown>,
  TSchema extends TablesRelationalConfig,
> extends NodePgSession<TFullSchema, TSchema> {
  private readonly dsqlClient: NodePgClient;
  private readonly dsqlSchema: RelationalSchemaConfig<TSchema> | undefined;
  private readonly dsqlOptions: NodePgSessionOptions;

  constructor(
    client: NodePgClient,
    dialect: PgDialect,
    schema: RelationalSchemaConfig<TSchema> | undefined,
    options: NodePgSessionOptions = {},
  ) {
    super(client, dialect, schema, options);
    this.dsqlClient = client;
    this.dsqlSchema = schema;
    this.dsqlOptions = options;
  }

  /**
   * Run a transaction. Reproduces the node-postgres BEGIN/COMMIT/ROLLBACK
   * flow (a dedicated pooled client per transaction) but hands the callback an
   * {@link AwsDsqlTransaction} instead of the stock transaction.
   */
  override async transaction<T>(
    transaction: (tx: AwsDsqlTransaction<TFullSchema, TSchema>) => Promise<T>,
    config?: PgTransactionConfig,
  ): Promise<T> {
    const isPool =
      this.dsqlClient instanceof Pool ||
      Object.getPrototypeOf(this.dsqlClient).constructor.name.includes("Pool");

    const session = isPool
      ? new AwsDsqlSession<TFullSchema, TSchema>(
          await (this.dsqlClient as Pool).connect(),
          this.dialect,
          this.dsqlSchema,
          this.dsqlOptions,
        )
      : this;

    const tx = new AwsDsqlTransaction<TFullSchema, TSchema>(
      this.dialect,
      session,
      this.dsqlSchema,
    );

    const configSql = buildTransactionConfigSQL(config);
    // `BEGIN` runs inside the try so a failure there still reaches the
    // `finally` and releases the client checked out above — otherwise every
    // failed BEGIN would leak a pool slot until the pool is exhausted.
    // Mirrors the connector's own AuroraDSQLPool.transaction(). The connector
    // logs rollback/release failures when a logger is configured; with none,
    // it is silent here too.
    let destroyClient = false;
    try {
      await tx.execute(configSql ? sql`begin ${configSql}` : sql`begin`);
      try {
        const result = await transaction(tx);
        await tx.execute(sql`commit`);
        return result;
      } catch (error) {
        try {
          await tx.execute(sql`rollback`);
        } catch {
          // The rollback failed, so this connection may still hold an aborted
          // transaction: destroy it instead of handing it back to the pool.
          // The original error is what the caller needs, so the rollback
          // failure is deliberately not rethrown (it would mask the cause).
          destroyClient = true;
        }
        throw error;
      }
    } finally {
      if (isPool) {
        try {
          (session.dsqlClient as PoolClient).release(destroyClient);
        } catch {
          // release() only throws when called twice; swallowing keeps the
          // original error propagating rather than replacing it here.
        }
      }
    }
  }

  /**
   * Run a transaction with automatic retry on Aurora DSQL optimistic-
   * concurrency conflicts (OC000/OC001, surfaced as SQLSTATE 40001 at COMMIT).
   *
   * The whole callback is re-run on each retry, so it must be idempotent — no
   * side effects (email, queue writes) that must not repeat. Retries always
   * restart the outermost transaction: a savepoint can't recover from a
   * conflict, so nested `tx.transaction()` blocks are never retried on their
   * own.
   *
   * @param transaction The (idempotent) transaction callback.
   * @param config Optional transaction config (isolation level, access mode).
   * @param retryConfig Optional retry overrides (defaults: maxRetries=3,
   *   baseDelayMs=50, maxDelayMs=5000).
   */
  transactionWithRetry<T>(
    transaction: (tx: AwsDsqlTransaction<TFullSchema, TSchema>) => Promise<T>,
    config?: PgTransactionConfig,
    retryConfig?: AwsDsqlRetryConfig,
  ): Promise<T> {
    return withRetry(() => this.transaction(transaction, config), retryConfig);
  }
}

/**
 * A node-postgres transaction. Nested `tx.transaction()` calls run inside a
 * savepoint, as in Drizzle's stock node-postgres transaction: the savepoint is
 * released when the callback resolves and rolled back when it throws.
 *
 * Aurora DSQL can't recover from an optimistic-concurrency conflict
 * (OC000/OC001, SQLSTATE 40001) by rolling back to a savepoint, so on those
 * errors the savepoint is left alone and the original error is rethrown. The
 * outermost transaction then rolls back, and `transactionWithRetry` (if used)
 * re-runs the whole transaction.
 */
export class AwsDsqlTransaction<
  TFullSchema extends Record<string, unknown>,
  TSchema extends TablesRelationalConfig,
> extends NodePgTransaction<TFullSchema, TSchema> {
  // The base class keeps these internal, so hold our own references for
  // building the nested transaction (mirrors AwsDsqlSession above).
  private readonly dsqlDialect: PgDialect;
  private readonly dsqlSession: PgSession<any, any, any>;

  constructor(
    dialect: PgDialect,
    session: PgSession<any, any, any>,
    schema: RelationalSchemaConfig<TSchema> | undefined,
    nestedIndex = 0,
  ) {
    super(dialect, session, schema, nestedIndex);
    this.dsqlDialect = dialect;
    this.dsqlSession = session;
  }

  override async transaction<T>(
    transaction: (tx: AwsDsqlTransaction<TFullSchema, TSchema>) => Promise<T>,
  ): Promise<T> {
    const savepointName = `sp${this.nestedIndex + 1}`;
    const tx = new AwsDsqlTransaction<TFullSchema, TSchema>(
      this.dsqlDialect,
      this.dsqlSession,
      this.schema,
      this.nestedIndex + 1,
    );
    await tx.execute(sql.raw(`savepoint ${savepointName}`));
    try {
      const result = await transaction(tx);
      await tx.execute(sql.raw(`release savepoint ${savepointName}`));
      return result;
    } catch (error) {
      if (!isDsqlRetryableError(error)) {
        await tx.execute(sql.raw(`rollback to savepoint ${savepointName}`));
      }
      throw error;
    }
  }
}
