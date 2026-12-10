import { RigsApi } from '@rigs/api/http';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import type { HttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

/** A `fetch` that talks to the daemon's Unix socket whatever the URL says. */
export const unixFetch = (socket: string): typeof fetch =>
  Object.assign((input: string | Request | URL, init?: RequestInit) => fetch(input, { ...init, unix: socket }), {
    preconnect: fetch.preconnect,
  });

/** Runs `effect` with an HTTP client that talks to the daemon on `socket`. */
export const withDaemon = <A, E>(socket: string, effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
  effect.pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provide(Layer.succeed(FetchHttpClient.Fetch, unixFetch(socket))),
  );

/** The daemon's typed API client; provide it with `withDaemon`. */
export const makeClient = HttpApiClient.make(RigsApi, { baseUrl: 'http://rigs' });
