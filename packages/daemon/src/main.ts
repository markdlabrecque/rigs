import { rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SqliteClient } from '@effect/sql-sqlite-bun';
import { BunHttpServer, BunRuntime } from '@effect/platform-bun';
import { HttpApiBuilder } from 'effect/http-api';
import { HttpRouter } from 'effect/http';
import { Layer } from 'effect';
import { RigsApi } from '@rigs/api/http';
import { resolveSocketPath } from '@rigs/api/schemas';
import { Inbox, InboxMigrations } from '@rigs/core';

import { SeatFollower } from './events.ts';
import { HandlersLive } from './handlers.ts';
import { HcTerminalHost, hcSocketPath } from './host/index.ts';
import { writeHookSettings } from './settings.ts';

const env = process.env;
const socket = resolveSocketPath(env);
const stateDir = env['RIGS_STATE_DIR'] ?? join(env['XDG_STATE_HOME'] ?? join(homedir(), '.local', 'state'), 'rigs');
// Seats live in a Rigs-owned hc session, never the person's default one.
const hcEnv = { ...env, HC_SESSION: env['HC_SESSION'] ?? 'rigs' };

const settingsFile = writeHookSettings(stateDir, { hookBinary: env['RIG_HOOK'] ?? 'rig-hook', socket });

// A socket file left by a crashed daemon would make the bind fail.
rmSync(socket, { force: true });

const Database = InboxMigrations.pipe(Layer.provideMerge(SqliteClient.layer({ filename: join(stateDir, 'rigs.db') })));
const InboxLive = Inbox.layer.pipe(Layer.provideMerge(Database));
const HostLive = HcTerminalHost({ socketPath: hcSocketPath(hcEnv), settingsFile, env: hcEnv });
const FollowerLive = SeatFollower.layer.pipe(Layer.provideMerge(Layer.mergeAll(InboxLive, HostLive)));

const ApiLive = HttpApiBuilder.layer(RigsApi).pipe(Layer.provide(HandlersLive));

const ServerLive = HttpRouter.serve(ApiLive).pipe(
  Layer.provide(BunHttpServer.layer({ unix: socket })),
  // The handlers' services are resolved per request, so they are provided to the server.
  Layer.provide(FollowerLive),
);

BunRuntime.runMain(Layer.launch(ServerLive));
