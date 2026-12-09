import { Deferred, Effect, Queue, Stream } from 'effect';
import type { Cause, Scope } from 'effect';

import { HostError } from './terminal-host.ts';

export type Json = string | number | boolean | null | ReadonlyArray<Json> | { readonly [key: string]: Json };
export interface JsonObject {
  readonly [key: string]: Json;
}

/** A server-initiated message (no id), such as hc's `event`. */
export interface Notification {
  readonly method: string;
  readonly params: unknown;
}

export interface HcConnection {
  readonly call: (method: string, params?: JsonObject) => Effect.Effect<unknown, HostError>;
  /** Notifications in arrival order; fails or ends when the socket closes. */
  readonly notifications: Stream.Stream<Notification, HostError>;
}

interface Reply {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly message?: unknown; readonly data?: { readonly kind?: unknown } };
}

const hostError = (message: string, kind?: string) =>
  new HostError(kind === undefined ? { message } : { message, kind });

const parseLine = (line: string): Reply | undefined => {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Line-delimited JSON-RPC 2.0 on a Unix socket. One connection serves many requests; replies are matched by id.
 * The socket closes with the scope.
 */
export const connect = (path: string): Effect.Effect<HcConnection, HostError, Scope.Scope> =>
  Effect.gen(function* () {
    const pending = new Map<number, Deferred.Deferred<unknown, HostError>>();
    const inbox = yield* Queue.unbounded<Notification, HostError | Cause.Done>();
    let closed = false;
    let buffer = '';
    const decoder = new TextDecoder();

    const close = (message: string) => {
      if (closed) {
        return;
      }
      closed = true;
      for (const waiter of pending.values()) {
        Deferred.doneUnsafe(waiter, Effect.fail(hostError(message)));
      }
      pending.clear();
      Queue.endUnsafe(inbox);
    };

    const onLine = (line: string) => {
      const reply = parseLine(line);
      if (reply === undefined) {
        return;
      }
      if (typeof reply.id === 'number') {
        const waiter = pending.get(reply.id);
        if (waiter === undefined) {
          return;
        }
        pending.delete(reply.id);
        if (reply.error === undefined) {
          Deferred.doneUnsafe(waiter, Effect.succeed(reply.result));
        } else {
          const kind = reply.error.data?.kind;
          const message = typeof reply.error.message === 'string' ? reply.error.message : 'hc error';
          Deferred.doneUnsafe(waiter, Effect.fail(hostError(message, typeof kind === 'string' ? kind : undefined)));
        }
      } else if (typeof reply.method === 'string') {
        Queue.offerUnsafe(inbox, { method: reply.method, params: reply.params });
      }
    };

    const socket = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          Bun.connect({
            unix: path,
            socket: {
              data: (_socket, chunk) => {
                buffer += decoder.decode(chunk, { stream: true });
                let newline = buffer.indexOf('\n');
                while (newline !== -1) {
                  const line = buffer.slice(0, newline);
                  buffer = buffer.slice(newline + 1);
                  if (line.trim() !== '') {
                    onLine(line);
                  }
                  newline = buffer.indexOf('\n');
                }
              },
              close: () => close('hc socket closed'),
              error: (_socket, error) => close(`hc socket error: ${error.message}`),
            },
          }),
        catch: (cause) => hostError(`cannot connect to hc at ${path}: ${String(cause)}`),
      }),
      (opened) =>
        Effect.sync(() => {
          close('hc connection released');
          opened.end();
        }),
    );

    let nextId = 0;
    const call = (method: string, params: JsonObject = {}) =>
      Effect.gen(function* () {
        if (closed) {
          return yield* Effect.fail(hostError('hc socket closed'));
        }
        nextId += 1;
        const id = nextId;
        const waiter = yield* Deferred.make<unknown, HostError>();
        pending.set(id, waiter);
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        return yield* Deferred.await(waiter).pipe(Effect.ensuring(Effect.sync(() => pending.delete(id))));
      });

    return { call, notifications: Stream.fromQueue(inbox) };
  });
