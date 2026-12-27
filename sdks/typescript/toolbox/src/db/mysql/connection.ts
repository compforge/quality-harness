import { traceAccess } from "@compforge/harness-common";
import type { Socket } from "node:net";
import type { TcpObservation } from "../../transport";
import type { Duplex } from "node:stream";
import { createConnection, type ConnectionOptions } from "mysql2";
import type { Connection } from "mysql2/promise";

/** Keep the native handle available so cancellation can destroy an unfinished handshake. */
export async function connectMysql(options: ConnectionOptions, signal?: AbortSignal, feedback?: TcpObservation,
  onDisconnect?: () => void): Promise<Connection> {
  signal?.throwIfAborted();
  const native = createConnection(options);
  const connection = native.promise();
  // mysql2's timeout includes the server greeting. Only a still-connecting socket is TCP evidence.
  const socket = (native as unknown as { stream: Socket }).stream;
  const connected = () => feedback?.connected();
  if (feedback) socket.once("connect", connected);
  let abort!: () => void;
  try {
    await new Promise<void>((resolve, reject) => {
      abort = () => {
        if (socket.connecting) feedback?.timedOut();
        destroyMysqlConnection(connection);
        reject(signal!.reason);
      };
      signal?.addEventListener("abort", abort, { once: true });
      native.connect(error => {
        if (error) return reject(error);
        // @spec mysql2 removes its handshake listener on success. Idle disconnects are connection events.
        // @case id=mysql_idle_disconnect,desc=`An established socket closes between requests`,expect=`Evict this session without replaying SQL`
        native.on("error", failure => {
          onDisconnect?.();
          const reason = failure.code === "PROTOCOL_CONNECTION_LOST" ? "connection_lost" : "driver_error";
          void traceAccess("mysql.disconnect", { reason }, async () => {});
        });
        resolve();
      });
      if (signal?.aborted) abort();
    });
    signal?.throwIfAborted();
    return connection;
  } catch (error) { destroyMysqlConnection(connection); throw error; }
  finally {
    socket.off("connect", connected);
    signal?.removeEventListener("abort", abort);
  }
}

/** @why Disposal must release the socket even when the peer never finishes its TCP half-close. */
export function destroyMysqlConnection(connection: Connection): void {
  // mysql2 3.23 destroy() only calls stream.end(); its promise wrapper omits the native handle in typings.
  const native = (connection as Connection & { connection: { stream: Duplex } }).connection;
  try { connection.destroy(); }
  finally { native.stream.destroy(); }
}
