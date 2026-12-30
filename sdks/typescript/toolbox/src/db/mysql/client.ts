import { raceSignal } from "race-signal";
import type { Client } from "../../client";
import { ConcurrencyPool } from "../../concurrency";
import { ToolboxError } from "../../errors";
import type { Connection, RowDataPacket } from "mysql2/promise";
import type { Database, DatabaseTarget, DatabaseRow, DatabaseQueryLimits, DatabaseQueryResult, SqlStatement } from "./types";
import { connectMysql, destroyMysqlConnection } from "./connection";
import { queryReadonlySession, validateQueryLimits } from "./readonly";
import type { ClientLifecycle } from "../../datasource";
import { mysqlEndpoint } from "../../network/endpoint";
import { ManagedTcpTransport, isConnectionNetworkError, Transport, type PodPythonTransport, type TransportPath } from "../../transport";
import { queryMysqlViaPod, queryMysqlViaPodBatch } from "./pod";

export interface MysqlDatabaseOptions extends ClientLifecycle {
  /** Per-route mapping and handshake budget. */
  connectTimeoutMs: number;
  /** Total acquisition budget; defaults to connectTimeoutMs times the route count. */
  acquireTimeoutMs?: number;
  queryTimeoutMs: number;
}
type ConnectionFactory = typeof connectMysql;
type Session = { kind: "tcp"; connection: Connection } | { kind: "python"; transport: PodPythonTransport };

function mysqlOperationError(error: unknown, phase: "connect" | "query"): unknown {
  if (!error || typeof error !== "object" || !("code" in error) || error.code !== "PROTOCOL_CONNECTION_LOST") return error;
  return new ToolboxError(`MySQL ${phase} failed: connection lost (PROTOCOL_CONNECTION_LOST)`, {
    kind: "connection_lost", code: error.code, cause: error,
  });
}

/**
 * @spec SQL is executed once; only native connection establishment may advance to another transport.
 * @why mysql2 reports a socket closed during handshake as PROTOCOL_CONNECTION_LOST, before any SQL is sent.
 * @case id=mysql_handshake_closed,desc=`Peer closes during handshake`,expect=`Try the next transport`,forbid=`Replay an interrupted query`
 */
export class MysqlDatabase implements Database {
  // A client owns one native session per target; serialize queries on both transports.
  readonly #queries = new ConcurrencyPool(1);
  readonly #connections = new Map<string, Promise<Session>>();
  readonly #transport: Transport;
  constructor(
    transport: Transport | readonly TransportPath[],
    private readonly options: MysqlDatabaseOptions,
    private readonly connect: ConnectionFactory = connectMysql,
  ) { this.#transport = transport instanceof Transport ? transport : new Transport(transport); }

  query(target: DatabaseTarget, sql: string, values: readonly unknown[]): Promise<DatabaseRow[]> {
    return this.#queries.run(() => this.#query(target, sql, values), this.options.signal);
  }

  /**
   * Independent statements in submission order, one session: a Pod transport pays the exec
   * and connection cost once instead of per statement. Fail-fast like query(); use query()
   * when a statement depends on an earlier result.
   */
  queryBatch(target: DatabaseTarget, statements: readonly SqlStatement[]): Promise<DatabaseRow[][]> {
    return this.#queries.run(async () => {
      if (!statements.length) return [];
      return this.#withSession(target, async (session) => {
        if (session.kind === "python") return queryMysqlViaPodBatch(session.transport, target, statements, this.options);
        const results: DatabaseRow[][] = [];
        for (const { sql, values } of statements) {
          const [rows] = await session.connection.execute<RowDataPacket[]>({ sql, values: [...values], timeout: this.options.queryTimeoutMs });
          results.push(rows as DatabaseRow[]);
        }
        return results;
      });
    }, this.options.signal);
  }

  /** Bounded, single-statement prepared execution on an isolated READ ONLY session (native only). */
  queryReadonly(target: DatabaseTarget, sql: string, values: readonly unknown[], limits: DatabaseQueryLimits): Promise<DatabaseQueryResult> {
    validateQueryLimits(limits);
    return this.#queries.run(async () => {
      const session = await this.#open(target);
      if (session.kind !== "tcp") throw new Error("Bounded readonly MySQL queries require a native TCP transport");
      try {
        return await queryReadonlySession(session.connection, sql, values, limits, this.options.signal);
      } catch (error) {
        throw mysqlOperationError(error, "query");
      } finally { destroyMysqlConnection(session.connection); }
    }, this.options.signal);
  }

  initialize(target: DatabaseTarget): Promise<void> {
    return this.#queries.run(async () => { await this.#session(target); }, this.options.signal);
  }

  #session(target: DatabaseTarget): Promise<Session> {
    this.options.signal?.throwIfAborted();
    const key = [target.host, target.port, target.database, target.user, target.password].join("\0");
    let pending = this.#connections.get(key);
    if (!pending) {
      const evict = () => { if (this.#connections.get(key) === pending) this.#connections.delete(key); };
      pending = this.#open(target, evict);
      this.#connections.set(key, pending);
      void pending.catch(evict);
    }
    return pending;
  }

  async #withSession<T>(target: DatabaseTarget, run: (session: Session) => Promise<T>): Promise<T> {
    this.options.signal?.throwIfAborted();
    const key = [target.host, target.port, target.database, target.user, target.password].join("\0");
    const pending = this.#session(target);
    let session: Session | undefined;
    try {
      session = await pending;
      this.options.signal?.throwIfAborted();
      return await run(session);
    } catch (error) {
      if (this.#connections.get(key) === pending) this.#connections.delete(key);
      if (session?.kind === "tcp") destroyMysqlConnection(session.connection);
      throw session ? mysqlOperationError(error, "query") : error;
    }
  }

  async #query(target: DatabaseTarget, sql: string, values: readonly unknown[]): Promise<DatabaseRow[]> {
    return this.#withSession(target, async (session) => {
      if (session.kind === "python") return queryMysqlViaPod(session.transport, target, sql, values, this.options);
      const [rows] = await session.connection.execute<RowDataPacket[]>({ sql, values: [...values], timeout: this.options.queryTimeoutMs });
      return rows as DatabaseRow[];
    });
  }

  #open(target: DatabaseTarget, onDisconnect?: () => void): Promise<Session> {
    return this.#transport.acquire<Session>({
      name: "MySQL connection", ...this.options,
      open: async (transport, attempt) => {
        if (transport.kind === "python") return { connection: { kind: "python", transport }, transport: transport.name };
        if (transport.kind !== "tcp") throw new ToolboxError("MySQL requires TCP or Pod Python", { kind: "unsupported_operation" });
        try {
          const address = mysqlEndpoint(target.host, target.port);
          return await ManagedTcpTransport.open(transport, address, attempt, async (endpoint, feedback): Promise<Session> => {
            const connection = await this.connect({
              host: endpoint.host, port: endpoint.port, user: target.user, password: target.password, database: target.database,
              connectTimeout: attempt.remainingMs(), dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
            }, attempt.signal, feedback, onDisconnect);
            return { kind: "tcp", connection };
          });
        } catch (error) { throw mysqlOperationError(error, "connect"); }
      },
      close: session => { if (session.kind === "tcp") destroyMysqlConnection(session.connection); },
      retryReason: error => isConnectionNetworkError(error) || error instanceof ToolboxError && error.kind === "connection_lost"
        ? String((error as NodeJS.ErrnoException).code) : undefined,
    });
  }

  async queryOne(target: DatabaseTarget, sql: string, values: readonly unknown[]): Promise<DatabaseRow | undefined> {
    return (await this.query(target, sql, values))[0];
  }
  close(): Promise<void> {
    return this.#queries.run(async () => {
      const pending = [...this.#connections.values()];
      this.#connections.clear();
      for (const result of await Promise.allSettled(pending)) {
        if (result.status === "fulfilled" && result.value.kind === "tcp") destroyMysqlConnection(result.value.connection);
      }
    });
  }
}

/** A datasource-bound MySQL client; the protocol adapter still supports explicit multi-target diagnostics. */
export class MysqlClient<Target extends DatabaseTarget = DatabaseTarget> implements Client {
  readonly #controller = new AbortController();
  readonly signal: AbortSignal;
  #initialization?: Promise<void>;
  #disposal?: Promise<void>;
  #database?: MysqlDatabase;
  #target?: Target;

  constructor(private readonly configuration: Target | (() => Promise<Target>), private readonly transport: Transport, private readonly options: MysqlDatabaseOptions) {
    this.signal = options.signal ? AbortSignal.any([options.signal, this.#controller.signal]) : this.#controller.signal;
  }

  initialize(): Promise<void> {
    this.signal.throwIfAborted();
    return this.#initialization ??= (async () => {
      this.#target = await raceSignal((typeof this.configuration === "function" ? this.configuration() : Promise.resolve(this.configuration)), this.signal);
      this.signal.throwIfAborted();
      this.#database = new MysqlDatabase(this.transport, { ...this.options, signal: this.signal });
      await this.#database.initialize(this.#target);
    })();
  }

  get database(): MysqlDatabase {
    if (!this.#database) throw new Error("MySQL client is not initialized");
    return this.#database;
  }
  get target(): Target {
    if (!this.#target) throw new Error("MySQL client is not initialized");
    return this.#target;
  }

  dispose(): Promise<void> {
    return this.#disposal ??= (async () => {
      this.#controller.abort(new Error("MySQL client disposed"));
      await this.#initialization?.catch(() => {});
      await this.#database?.close();
    })();
  }
}

export async function openMysql<Target extends DatabaseTarget>(configuration: Target | (() => Promise<Target>), transport: Transport, options: MysqlDatabaseOptions): Promise<MysqlClient<Target>> {
  const client = new MysqlClient(configuration, transport, options);
  try { await client.initialize(); }
  catch (error) { await client.dispose(); throw error; }
  options.onDispose?.(() => client.dispose());
  return client;
}
