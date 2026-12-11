# Rigs: plan

Working title: **Rigs**. A small, understandable system for running a team of interactive Claude Code agents
that message each other reliably. It's a rebuild inspired by [OpenRig](https://github.com/mvschwarz/openrig),
not a fork of it.

## Why rebuild instead of fork

OpenRig's ideas are good, but its scope is far wider than this project's:

- About 314k lines in the daemon, 77k in the CLI and 16k in the TUI, with 240 database migrations.
- Codex appears in 281 files and tmux in 270. Removing Codex, Pi, OMP and the stub runtime, and replacing tmux as
  the terminal host, means touching hundreds of files.
- Herdr support in OpenRig is a viewing layer (herdr-app shows views as a grid). The agents still run in tmux.
- The message delivery path this plan replaces is OpenRig's most hardened code: `session-transport.ts` is 6,263
  lines and `adapters/tmux.ts` is 3,982, mostly reading the screen to avoid typing over drafts and prompts.
- Once cut that deeply, a fork can't merge upstream, so we'd own all of it anyway.

OpenRig stays useful as a reference: its design ideas, and its record of failure cases (see "Risks").

## Scope

**In:**

- Claude Code agents only, run **interactively** (a real TUI session a person can watch and type into).
- **herdr-core** (`hc`, viewed with `hc attach`) as the terminal host instead of tmux.
- A runtime adapter architecture with two implementations: `claude-code` and `terminal`. Only `claude-code` is
  built for now; `terminal` waits until a non-Claude seat is needed (2026-12-09).
- Durable messaging between agents using the hybrid delivery design below.

**Out, for now:**

- Codex, Pi, OMP or any other runtime.
- tmux. The terminal host interface leaves room to add it back later.
- OpenRig's startup layout and overview views. `up` starts seats and nothing else; arranging them is Herdr's job.
- Missions, workflows, gateways, multi-host relay.

**Later:** a local web page to watch and talk to a team (phase 5), then a desktop app (phase 6).

## Core concepts

| Concept | Meaning |
|---|---|
| **Daemon** | One local process that owns all state (SQLite), starts and restores agents, and brokers messages. Every client talks to it; none keeps its own state. |
| **Team spec** | A YAML file listing the seats in a team: name, working folder, guidance file. |
| **Team** | A running instance of a spec. |
| **Seat** | A stable address, such as `builder@myteam`. The Claude session behind it can be replaced (after a crash or a full context window) and the address stays the same. |
| **Session** | One Claude Code process in one Herdr pane, with its Claude session id, so it can be restored with `claude --resume <id>`. |
| **Message** | A durable row in the inbox. States: `queued` → `delivered` → `claimed` → `done`. "Delivered" means the text reached the agent; "done" means the agent handled it. |
| **Terminal host** | The interface for the terminal layer: create pane, run command, send text, read pane, is the process alive. Herdr-core is the first implementation; the Herdr fallback is deferred until hc fails us. |
| **Runtime adapter** | How to launch, check readiness of, and install files into one kind of seat: `claude-code` or `terminal` (deferred). Sits on top of the terminal host. |

## Message delivery: the hybrid design

The inbox stores messages durably. The hard part is waking the recipient, because an idle Claude Code session is
just waiting for typed input. Delivery depends on the seat's state, which comes from hc's events, not from hooks and
not from reading the screen (decided 2026-12-09, see "Decisions so far"):

- **hc tells the daemon the seat's state.** Claude Code reports its own status to the terminal (OSC 7501), and hc
  turns that into `turn` and status events: `working`, `done`, `idle`, `blocked`, plus `finished` with an exit
  code when the process ends. This also catches what hooks miss: Esc-interrupted turns (no `Stop` fires), and
  permission prompts and the trust dialog, which hc reports as `blocked` at once.
- **Hooks only carry mail.** `UserPromptSubmit`, `PostToolUse` and `Stop` ask the daemon for waiting messages and
  return them. They never change the seat's state.
- **The terminal host interface exposes turn events,** so the Herdr fallback must supply its own (from its hook-
  driven status) to stay a drop-in.

**Seat states:** `busy`, `idle`, `waking`, `blocked` (waiting on a permission prompt or dialog), `dead`. `waking`
is the daemon's own flag ("doorbell rung, waiting for the turn to start"); hc doesn't know about doorbells.

**Busy seat** (a turn is running): messages wait in the inbox and are delivered by hooks, never typed.

- `PostToolUse` returns new messages as `additionalContext`, so a long turn sees mail between steps.
- `Stop` checks the inbox before the turn ends (below).

**Ending a turn.** The `Stop` hook is a shortcut, not the source of truth:

1. The `Stop` hook asks: "Anything for me before I stop?" Mail waiting: the daemon marks it delivered and returns
   it. The hook replies `{"decision": "block", "reason": "<messages>"}` and Claude keeps working.
2. When hc reports the turn ended, the daemon handles it in one SQLite transaction: if mail is waiting, ring the
   doorbell (seat `waking`); otherwise mark the seat `idle`. The handler must be safe to run twice (each turn ends
   with two `done` status events).

**Message arrival** is also one transaction: insert the row and read the seat's state.

- `busy`: do nothing; a hook or the turn-end handler will deliver it.
- `idle`: set the seat to `waking` and ring the doorbell.

**The race is closed by ordering, not by hooks.** The daemon applies arrivals and turn ends one at a time. If the
message is stored first, the turn-end handler finds it and rings. If the turn end is handled first, the seat is
already `idle` when the message arrives, and the arrival rings. Either way nothing is stranded.

**The doorbell** (idle seat): the daemon types a short fixed line into the pane through the terminal host, such
as "You have new messages." The `UserPromptSubmit` hook on that turn attaches the actual messages as context. Message
content never passes through the screen, and typing only happens when hc reports the seat `idle` or `done`.

**Edge cases:**

- **Permission prompts and dialogs:** hc reports the seat `blocked`. Never ring a blocked seat (hc also refuses
  to type into one).
- **A person typing in an idle seat (a draft):** a draft is text a person attached with `hc attach` has typed but
  not submitted. hc's draft protection holds a send until they submit or clear it, and each keypress extends the
  wait. After 60 s with no keys it pastes the doorbell after the draft and submits both. So the doorbell goes on
  its own line and must make sense after a stray fragment (for example "[rig] You have new messages."). Skipping
  the doorbell while a person is attached is an option if hc can tell the daemon a viewer is attached (unchecked).
  Don't change hc's `draft_wait`: it is global hc config, not per Rigs session.
- **A crash mid-turn:** no `Stop` hook fires. hc's `finished` event (with exit code and signal) moves the seat to
  `dead`.
- **`Stop` hook loops:** Claude Code passes `stop_hook_active: true` when a `Stop` hook has already blocked in this
  turn. Cap how many times the inbox check can extend one turn.
- **At-least-once delivery:** anything `delivered` but not `claimed` after a timeout is delivered again. Agents
  treat messages as idempotent by id.

### Delivery options considered

- **Typing whole messages into the pane (OpenRig today):** rejected. It needs constant screen-reading to avoid
  drafts, menus and collapsed pastes, which is most of OpenRig's 10k lines of transport and tmux code.
- **Doorbell only:** kept, but only for confirmed-idle seats.
- **Hooks only:** kept for carrying mail to busy seats. On its own it can't wake an idle agent, because no hook
  fires while Claude waits for input.
- **Seat state from hooks** (the original plan): replaced by hc's turn events. Hooks miss Esc-interrupted turns, and
  `Notification` reports a permission prompt about 6 s late.
- **The agent blocks in a "wait for mail" tool call:** rejected as the main path. It relies on the agent choosing to
  call it, holds a turn open, and makes the session hard for a person to talk to. (OpenRig has this as
  `rig_queue_wait`.)
- **Headless agents driven by a protocol (Agent SDK, `claude -p --resume`, ACP):** the cleanest delivery, but you
  lose the live interactive terminal, and interactive agents are preferred. Revisit for seats nobody watches.

## Architecture

The stack is TypeScript on Bun with Effect; see "Decisions so far".

```
 rig CLI                       browser (phase 5; other devices through `tailscale serve`)
     |                              |
     |                        rig ui: Bun server on localhost; serves the page,
     |                              | reads transcripts, relays to the daemon
     +---- HTTP over the daemon's unix socket ----+
                         |
                      daemon
            /            |              \
     SQLite        runtime adapters     hook endpoint (mail only:
   (seats,        (claude-code,        Stop, PostToolUse,
   sessions,       terminal)            UserPromptSubmit)
   messages)           |
                  terminal host: herdr-core
                  (seat state from turn events;
                   a person watches with `hc attach`)
```

- **Hooks** are tiny scripts (or one script with a mode argument) that post to the daemon and print its answer.
  They're installed in each managed launch's own settings, not the user's global settings.
- **Agents send messages** through the CLI (`rig send <seat> "<text>"`) from Bash, or through an MCP tool.
  Start with the CLI; add MCP if the CLI proves awkward for agents.
- **Seat guidance:** text the daemon builds per seat and passes at launch with `--append-system-prompt`: who the
  agent is, who its teammates are, how to send, read and close messages, then the role text from the seat's guidance
  file. Rigs writes nothing into the seat's folder.

## CLI

The binary is `rig`, the same name as OpenRig's CLI. The collision is accepted.

| Command | Does |
|---|---|
| `rig daemon start` / `stop` | Run the daemon |
| `rig up <spec> [--cwd <folder>] [--team <name>]` | Start every seat in a team, nothing more; the flags override every seat's cwd and the spec's team |
| `rig down <team>` | Stop a team's seats |
| `rig ps` | Seats, their state and their inbox counts |
| `rig send <seat> <text>` | Queue a message |
| `rig inbox` | For an agent: list, claim and close its own messages |
| `rig attach <seat>` | Attach this terminal to the seat (`hc attach`; Ctrl+\ detaches) |
| `rig ui` | Serve the team's web page on localhost (phase 5) |

## Phases

### Phase 0: confirm herdr-core can host agents (spike)

OpenRig talks to herdr-app through its control socket, but only to arrange views. Confirm herdr-core can
programmatically:

- create a pane and run a command in it,
- send text to a pane,
- read a pane's contents (for diagnostics, not delivery),
- report whether the pane's process is still alive.

Start by reading how OpenRig's Herdr code (48 files) uses the socket, then test it directly.
**Exit:** a script that starts `claude` in a Herdr pane, sends it a line, and detects when it exits.
If herdr-core can't do this, decide between the Herdr TUI, a different host, or tmux behind the same interface.

**Result (2026-12-09): passed on both Herdr 0.9.5 and herdr-core 0.1.22.** Each has a spike script (Python,
standard library only, talking to the control socket directly). Each script launches `claude` through the launcher,
sends `Reply with exactly one word: PONG`, sees `PONG` on screen, sends `/exit` and detects the exit. Both hosts
also detected a `kill -9` of claude immediately.

- Herdr 0.9.5 (the `herdr` package): `herdr --session rigs-spike server &`, then
  `spike/phase0.py --session rigs-spike`.
- herdr-core (`pacman -S herdr-core`, binary `hc`): `HC_SESSION=rigs-spike hc server start`, then
  `spike/phase0_hc.py --session rigs-spike`. The script also runs the `kill -9` test.

Both hosts:

- **Environment leak:** a terminal inherits the environment of whatever started the server or core. Started from a
  Claude Code session, that's `CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CONFIG_DIR` and about 15 other
  `CLAUDE*` variables. On hc it comes from the core, not the calling client: removing variables from the `hc` call
  changes nothing. Both spikes remove every `CLAUDE*` variable in the launch line (`exec env -u …
  <launcher>`). The launched session then gets its own session id and the account its folder routes to. This
  widens the `CLAUDE_CONFIG_DIR` decision below: remove all `CLAUDE*` variables, not only that one. (Alternatively,
  start the host with a clean environment; hc's `server.restart` takes a replacement environment.)
- **Launch with `exec`**, so the terminal's program is claude and its exit is the terminal's exit.
- **Rigs' hooks stay the source of truth** for idle and busy, since that switch has to be one SQLite transaction.
  Each host's own status is useful for diagnostics and for the viewer.

Herdr 0.9.5:

- **Isolation:** `herdr --session <name> server` runs a headless server with its own socket
  (`~/.config/herdr/sessions/<name>/herdr.sock`).
- **Protocol:** newline-delimited JSON, `{"id", "method", "params"}`. The server closes the connection after each
  reply, except an `events.subscribe` stream. Socket enums use snake_case (`recent_unwrapped`), while the CLI uses
  kebab-case. `herdr api schema --json` prints the schema.
- **Methods used:** `workspace.create` (cwd, env, label), `pane.send_input` (text plus keys such as `enter`, in one
  call), `pane.read`, `pane.wait_for_output`, `pane.process_info`, `workspace.close`, and `events.subscribe` with
  `pane.exited`, `pane.agent_detected` and `pane.agent_status_changed`.
- **Exit:** `pane_exited` with no exit code or signal. The pane closes (and its workspace, if it was the only pane),
  so its last screen is gone.
- **Status** comes from Herdr's Claude integration, a hook (`hooks/herdr-agent-state.sh`) that `herdr integration
  install claude` put in both accounts' settings. Idle arrived about 4 s after launch, at real readiness.
- **Typing** is raw: `pane.send_input` has no protection for a person's draft.
- `pane.report_agent` and `pane.report_metadata` let Rigs show seat state and inbox counts in Herdr's sidebar.
- `pane.read` with `lines: 60` took about 5 s on an idle Claude pane. Keep reads to diagnostics.
- **Viewer:** the Herdr TUI (`herdr --session <name>`) shows the session's workspaces.

herdr-core 0.1.22:

- **Isolation:** `HC_SESSION=<name>` gives a separate core with its own socket
  (`$XDG_RUNTIME_DIR/herdr-core/<name>.sock`). `hc server status` starts a core if none is running, so set
  `HC_SESSION` before any `hc` call. The core runs as a systemd user service and survives logout.
- **Protocol:** JSON-RPC 2.0, one message per line, and one connection serves many requests. Start with
  `hello {generation: 1}`. `hc schema` prints an OpenRPC schema.
- **Methods used:** `terminal.run` (`line` or `argv`, cwd, name, labels, `no_parent`, `no_notify`), `terminal.get`
  (foreground process and pid, status, turn), `terminal.send` (`wait: true` returns when the turn ends),
  `terminal.read`, `terminal.kill`, `terminal.rm`, and `events.subscribe`. A subscription can't name a terminal
  that doesn't exist yet. Filter on a label set at launch instead, which is also how a daemon would watch a whole
  team.
- **Exit:** a `finished` event with `exit_code` and `signal` (`signal: 9` for the kill). The finished terminal stays
  until `terminal.rm`, so `hc read` still works on it after a crash.
- **Status** comes from Claude Code itself: its binary emits OSC 7501 reports (`idle`, `working`, `done`, with a
  short summary in `msg`), with no hook needed. The first `idle` arrives about 0.1 s after launch, before claude is
  in the foreground, so it isn't a readiness signal. Use the `SessionStart` hook for readiness.
- **Typing is draft-aware:** `terminal.send` pastes, then presses Enter only after about 3 s of quiet, or after a
  person sends or clears their draft (up to 60 s from their last key). It refuses a `blocked` program unless
  `force`, and `if: "idle"` makes it type only when idle. It also handled a booting agent: sent 0.3 s after launch,
  the reply came back 2.3 s later. This covers most of the plan's doorbell edge cases ("a person typing in an idle
  pane", "never ring a blocked seat").
- **Parent notes:** hc types notes about a child into its parent terminal by default. Rigs must launch seats with
  `no_parent` and `no_notify`, or set `notes = false` in `~/.config/herdr-core/config.toml`.
- `hc server restart` keeps programs running across a core upgrade.
- **Viewer:** hc has no layout or UI of its own. A person watches a seat with `hc attach <t>` in any terminal
  (Ctrl+\ detaches) or through herdr-app (the desktop app, not installed here). I haven't checked whether the
  Herdr 0.9.5 TUI can show hc terminals.

| | Herdr 0.9.5 | herdr-core 0.1.22 |
|---|---|---|
| Exit report | event only | event with exit code and signal; screen kept |
| Claude status | Herdr's hook in account settings | Claude Code's own OSC 7501 |
| Readiness | status `idle` is real readiness | first `idle` is too early; use `SessionStart` |
| Safe typing | none | waits for a person's draft; refuses blocked; `if: idle` |
| Connections | one per request | persistent JSON-RPC |
| Viewer | built-in TUI | `hc attach`, or herdr-app |
| Maturity | 0.9.x | 0.1.x |

Decision (2026-12-09): herdr-core is the terminal host, in a Rigs-owned `HC_SESSION`, with `hc attach <t>` for
viewing a seat. Herdr 0.9.5 stays a working fallback behind the same interface.

### Phase 1: messaging spike

The smallest test of the hybrid design: two Claude Code sessions in hc terminals, an inbox in SQLite, seat state from
hc's turn events, and `Stop`, `PostToolUse` and `UserPromptSubmit` hooks carrying mail.
**Exit:** messages sent to a busy agent arrive by hook; messages sent to an idle agent arrive by doorbell; a message
sent during the busy-to-idle switch is never lost (test this in a loop).

It's built as real packages (`core`, `daemon`, `hooks`, `cli`), not throwaway spikes, in two slices:

1. **Wake an idle seat.** The inbox and its transactions in `core`; a daemon on a Unix socket with typed routes
   (Effect `HttpApi`); the daemon following hc's turn and status events for seat state (`idle`, `busy`, `blocked`,
   `dead`); one compiled hook binary; seats launched in hc with `RIGS_SEAT` set and Rigs' hooks passed per launch;
   `rig send`. Exit: a message sent to an idle seat rings the doorbell and arrives in its next turn.
2. **Busy delivery and the race.** `PostToolUse` and `Stop` deliver mail during a turn (with a cap on how often `Stop`
   can extend one turn); the turn-end handler rings for mail that arrived during the turn, including Esc-interrupted
   turns; a `waking` seat that never starts its turn times out. Verify that hc reports `done` only after `Stop`
   hooks finish (no `done` while a `Stop` hook is extending the turn). Exit: the race test passes, both against
   SQLite with concurrent calls and end to end with two real seats.

**End-to-end check for slice 1:** `RIGS_CLAUDE=~/bin/claude-router bun scripts/e2e-wake.ts` from the repository
root. It builds `rig` and `rig-hook`, starts a core (temporary `HC_SESSION`) and the daemon (temporary state folder),
starts a seat in a trusted folder (`RIGS_E2E_TRUSTED_DIR`, default the repository), waits for `idle`, runs
`rig send` and checks that the seat's reply carries a marker only the message body can produce. It also starts a
seat in an untrusted folder and checks that it is reported `blocked`. It prints the Claude Code, hc and Bun versions,
cleans up after itself, and is not run by `bun run check` or CI.

**End-to-end check for slice 2:** `RIGS_CLAUDE=~/bin/claude-router RIGS_E2E_ROUNDS=20 bun scripts/e2e-race.ts`
(shared setup in `scripts/e2e-lib.ts`; not run by `bun run check` or CI). Seats launch through a wrapper adding
`--permission-mode default` and allowing only `sleep` and a `rig-send` wrapper; hooks run through a wrapper that
logs each call's start, end and whether it carried mail. It checks:

- **Race:** seats `a` and `b` each run a turn of random `sleep`s and two `rig send`s to the other, and the script
  sends a fifth message at a random moment. A round ends when both seats are idle (hc and daemon) with nothing
  queued, checked twice 3 s apart. A message still queued then is lost.
- **Blocked:** a message to a seat on a permission prompt (a Bash `touch` outside the allowed list) stays queued,
  no doorbell is typed, and it is delivered once the prompt is answered.
- **Esc:** a message waiting during a `sleep 30` that is interrupted with Esc is delivered by the doorbell.
- **Done after Stop:** seat `stopcheck` has a Stop hook that waits 5 s and blocks once on its own. The script
  follows hc's status events and compares their times with the hook log.

Result (2026-12-09; Claude Code 2.1.341, hc 0.1.22, Bun 1.4.3), all four pass:

- Race: N = 20 rounds, 100 messages, 0 lost, 341 s. Hook calls that carried mail: `PostToolUse` 61,
  `UserPromptSubmit` after a doorbell 31, `Stop` 2.
- Blocked: passes.
- Done after Stop: hc reports `done` only after `Stop` hooks finish. The two `Stop` calls ran 0–5.0 s and
  5.5–10.5 s after the first began; hc's statuses were `working` before them and one `done` 17 ms after the last
  ended, with no `done` in between. Same result in five runs.
- Esc: passes; the message came by the doorbell about 1 s after Esc. After Esc, hc goes `working` → `idle` with
  no `done`, so `toSeatEvent` maps `idle` to a turn end as well as `done`. The usual `done`, `idle` after a normal
  turn still ends it once: repeats of the same event are dropped, and a turn end on a `waking` seat changes
  nothing. (The first run, with only `done` mapped, left the seat `busy` and the message queued for 90 s.)

Message claiming, closing and redelivery stay out of phase 1; they come with `rig inbox` in phase 3.

**Spikes before the slices (2026-12-09; Claude Code 2.1.340, hc 0.1.22, Bun 1.4.3, Effect 4.2.1):**

- **Hooks.** `--settings <file>` adds hooks alongside the account's own; it doesn't replace them. Hooks inherit
  the seat's environment (`RIGS_SEAT`). `UserPromptSubmit` accepts `additionalContext` as JSON or plain stdout;
  `PostToolUse` only as JSON (`hookSpecificOutput.additionalContext`), so always reply in JSON. `Stop` with
  `{"decision": "block", "reason": …}` continues the turn, and the next `Stop` in that turn has
  `stop_hook_active: true`. The screen then shows "Stop hook reported a problem" with the reason, so a person sees
  delivered mail as a hook "problem". Every hook input carries a per-turn `prompt_id`.
- **Gaps in the hooks.** A turn interrupted with Esc (for example a denied permission) fires no `Stop`, so hooks
  alone would leave the seat `busy`. hc's events do see it: the turn ends with state `idle`. For permission
  dialogs, `PermissionRequest` fires as the dialog appears, about 6 s before `Notification`
  (`notification_type: "permission_prompt"`); hc reports `blocked` within 0.1 s. Slash commands fire no
  `UserPromptSubmit`. These gaps led to taking seat state from hc only (see "Decisions so far").
- **Doorbell.** Don't use `terminal.send`'s `if: "idle"`: after a normal turn hc reports `done` and stays there, so
  it would almost never ring. Ring with a plain `terminal.send` after checking that hc's status is `idle` or
  `done`. hc refuses to type into a `blocked` seat on its own. A send to a `working` seat is typed at once and
  queued by Claude Code, so don't ring then. Follow `turn` events, not status events: each turn ends with two
  `done` status events. Draft protection works for a person attached with `hc attach`: a send waits until they
  submit or clear their draft. But after 60 s of no keys it pastes onto their draft and submits both, so the
  doorbell line must still make sense with a prefix. Keys sent through the API don't count as a draft.
- **Daemon socket and hook binary.** Effect's Bun HTTP server and client both take a Unix socket directly
  (`BunHttpServer.layer({ unix })`, `BunHttpClient.layerOptions({ unix })`); delete a stale socket file before
  listening. In 4.2.1 the modules are `effect/http` and `effect/http-api`. Hook binaries are about 72 MB, almost
  all of it the Bun runtime. Startup plus a round trip: about 9 ms with no Effect, 10 ms with Effect Schema only,
  14 ms with the full typed client (all with `--minify --bytecode`, which needs no top-level await). The hook is a
  thin client that imports only the shared Schemas; the CLI uses the typed `HttpApiClient`.
- **Launch.** A seat's folder must already be trusted in its account. An untrusted folder opens on the trust
  dialog, which hc reports as `blocked` ("trust this folder"); `rig up` should report that instead of waiting.

### Phase 2: seats and sessions

Phase 1 built most of the old phase 2: on-disk SQLite with migrations (`packages/core/src/inbox/schema.ts`), the
`TerminalHost` interface with hc behind it (`packages/daemon/src/host/`), the hook endpoint and the delivery logic.
Phase 2 gives seats and sessions a durable record:

1. **Runtime adapter seam.** The Claude-specific launch (argv, `--settings`, `RIGS_SEAT`, removing `CLAUDE*`
   variables; today in `packages/daemon/src/host/launch.ts`, used by `hc.ts`) moves into a `claude-code` runtime
   adapter. The terminal host only runs a given argv in a folder.
2. **Seat record.** The `seats` table gains the seat's working folder and runtime.
3. **Sessions table.** One row per Claude process: seat, Claude session id, hc terminal, started and ended times,
   exit code. A `SessionStart` hook records the session id (moved here from phase 3); hc's `finished` event
   closes the row.
4. **Daemon restart.** On startup, seats whose terminals are gone are marked `dead`. Restoring them stays in
   phase 4.

**Exit:** a test starts a seat, kills and restarts the daemon, and the database still has the seat, its session id
and the right live or dead state. `bun run check` passes; `scripts/e2e-wake.ts` and `scripts/e2e-race.ts` still
pass.

Deferred: the Herdr fallback terminal host (until hc fails us; the interface already leaves room) and the
`terminal` runtime adapter (until a non-Claude seat is needed).

### Phase 3: teams and the CLI

Phase 2 left a daemon with a seat start route and `rig send`. Phase 3 is two slices, each its own issue and inflow
plan; slice B depends on slice A.

1. **Run a team.** A team spec in YAML (team name, optional team account, and seats with a name, working folder,
   guidance file and optional account), validated with Effect Schema. `rig daemon start` / `stop`, `rig up <spec>`,
   `rig down <team>`, `rig ps` (seats, state, inbox counts) and `rig attach <seat>` (a thin wrapper over
   `hc attach`). `rig up` starts seats and waits for each to settle (first idle); a seat stuck on the trust dialog
   (hc `blocked`) is reported, never waited on to be unblocked. The spec's account pin goes through the `claude-code` adapter (see "Decisions so far").
   Exit: a two-seat team starts from a spec, `rig ps` shows both idle, `rig send` between them works and `rig down`
   stops both; a seat in an untrusted folder is reported as blocked by `rig up`.
2. **Agents handle their mail.** `rig inbox` for an agent (its seat from `RIGS_SEAT`): list its messages, claim
   one, mark it done (`delivered` → `claimed` → `done`). Seat guidance passed with `--append-system-prompt` (see
   "Architecture"), stored on the seat so a phase 4 restore can pass it again, and visible from the CLI. Check that
   the appended prompt survives `/clear` and compaction and passes through the launcher. Redelivery of delivered but
   unclaimed mail stays in phase 4.
   Exit: an agent started by `rig up` knows its name and teammates without being told in chat, and uses `rig inbox`
   to claim and close a message sent to it.

Out of phase 3: the Herdr fallback host, the `terminal` adapter, layout, and phase 4's restore, liveness and
redelivery.

### Phase 4: restore and resilience

Phase 3 left seats that are marked `dead` when they exit or when the daemon starts and finds them gone, and a
`rig up` that starts a team's seats fresh. Phase 4 is two slices, each its own issue and inflow plan; slice B
depends on slice A. Restore happens only on request: `rig up` brings dead seats back, the daemon never relaunches
a seat on its own.

1. **Bring seats back.** `rig up` on a team resumes each seat that died unexpectedly with `claude --resume <id>`,
   using the seat's last Claude session id, its folder, account and the guidance it was started with, so the agent
   keeps its conversation. Live seats are left alone. A seat stopped with `rig down` starts fresh from the spec. If
   the resume fails (the process ends before hc reports idle or blocked), the seat starts fresh and `rig up` says
   so. This covers a seat crash, a daemon restart and a reboot. `rig daemon start` makes sure hc's core is
   running, since nothing starts it after a reboot. On daemon start, a seat still busy from its launch is re-synced
   with hc: if hc says idle or done, it becomes idle and waiting mail rings.
   Exit: kill a seat and restart the daemon; `rig up` resumes it and it remembers something from before. A
   reboot-like case (hc's core stopped) is covered by `rig daemon start` and `rig up`. Checked end to end with a
   real seat, not only the fake-host restart test.
2. **Don't lose mail.** At-least-once delivery (see "Message delivery"): mail `delivered` but not `claimed` after
   a timeout goes back to `queued` and is delivered again. The timeout defaults to 10 minutes and is changed with
   `RIGS_REDELIVERY_TIMEOUT_MS`. Mail queued for a dead seat is delivered once the seat is resumed.
   Exit: a message delivered and never claimed is delivered again after the timeout; a message sent to a dead seat
   arrives after `rig up` resumes it.

Out of phase 4: restoring seats automatically (planned for phase 6, slice 2), replacing a session when its context
fills, new liveness checks, the Herdr fallback host and the `terminal` adapter.

### Phase 5: a web page for the team

Phase 4 left a team that a person watches and steers from the terminal: `rig ps`, `rig send` and `rig attach`.
Phase 5 adds a local web page for the same team, started by `rig ui`: a small Bun server that serves the page and
relays to the daemon's unix socket. The daemon keeps its unix socket only. The page is another client; the
terminal stays, and `rig attach` is still how a person takes over a seat. Two slices, each its own issue and inflow
plan; slice B depends on slice A.

- **Where it listens.** `rig ui` listens on localhost only. To use it from another device, publish it to the
  tailnet over HTTPS with `tailscale serve`. Rigs has no login code.
- **A seat's conversation** comes from Claude Code's transcript JSONL file, read-only. `SessionStart` already
  carries `transcript_path`; the daemon stores it on the seat's session row next to the Claude session id (an
  additive migration). Only user, assistant and tool records are read, validated with Effect Schema; unknown record
  types are skipped. Rigs never writes to the file. The format isn't a public contract, so pin the tested Claude
  Code version, as for hooks. Tested with Claude Code 2.1.341.
- **Updates** come from polling every second or two, not live streaming.
- **Frontend stack:** React with TSX, bundled by Bun through the Bun.serve HTML import; no router, state library,
  component kit or CSS framework.

1. **See the team.** `rig ui` serves the page on localhost and relays to the daemon. The page shows the team's
   seats and their state, one seat's conversation from its transcript, and the team's message log, from one new
   daemon endpoint that lists a team's messages.
   Exit: with a running two-seat team, `rig ui` shows both seats' states updating, a seat's conversation including
   a reply it just made, and mail between the seats. Reachable from another device through `tailscale serve`
   (a manual check, documented).
2. **Talk to a seat.** What a person types in the page reaches the seat as mail from them, through the inbox, with
   the same delivery guarantees as `rig send`. The seat's reply shows up in the conversation view.
   Exit: a message typed in the page to an idle seat wakes it, and its reply appears in the page.

**End-to-end check for slice A:** `RIGS_CLAUDE=~/bin/claude-router bun scripts/e2e-ui.ts` (shared setup in
`scripts/e2e-lib.ts`; not run by `bun run check` or CI). It starts a two-seat team and `rig ui` on a free port, and
checks that `/` returns HTML, `/api/seats` shows both seats with states that change as they work, one seat's mail
to the other is listed by `/api/teams/<team>/messages`, and the receiver's `/api/seats/<seat>/conversation`
includes its reply (a marker only the message can produce). The script also covers slice B's send: it then sends
to an idle seat through `POST /api/seats/<seat>/messages` and finds its reply in the conversation. The tailscale
check stays manual (see `docs/ui.md`).

Out of phase 5: logins, multi-user and remote access beyond `tailscale serve`; starting and stopping teams or
editing specs from the page; live streaming; replacing the terminal; the Herdr fallback host and the `terminal`
adapter.

### Phase 6: desktop app

Phase 5 left a page served by `rig ui` on localhost. Phase 6 first adds the two daemon features the app depends on,
then wraps the same page in a Tauri app for Mac and Linux with the two things a browser tab can't do well: a tray
icon and native notifications. Everything else stays in the page. Four slices, each its own issue and inflow plan,
in this order.

- **Shell:** Tauri 2, loading the phase 5 page in the system webview (WKWebView on Mac, WebKitGTK on Linux). Keep
  the Rust to Tauri's setup and config; anything that can live in the page's TypeScript does.
- **`rig ui` runs as a sidecar.** On launch the app starts `rig ui` on a free port and loads it; on quit it stops it.
- **The daemon:** if the daemon is down when the app starts, the app runs `rig daemon start` (which also starts hc's
  core). On quit it leaves the daemon running, so the CLI and other clients keep working. Starting the daemon at
  login waits until seats restore on their own (slice 2) has been used for a while.
- **What needs the person:** a seat that is `blocked` (a permission prompt or dialog) or `dead`, and new mail to the
  person. These are the only events that notify. Turn ends and mail between seats don't.
- **Updates** come from polling, as in phase 5.

1. **Mail to the person.** Today `user` is only a sender: a seat's `rig send user ...` fails with SeatNotFound.
   Add the person as an address seats can send to. Mail to it is stored like any message but never rings a doorbell
   (there is no session to wake). One endpoint lists it; the page shows it and lets the person mark it done. Seat
   guidance tells agents how to reach the person. This is also what replies to an outside client (Hermes, v2 of
   #32) would build on.
   Exit: a seat's `rig send user` stores a message that the page lists, and marking it done there moves it to `done`.
2. **Seats restore on their own.** On daemon start, seats that were running before it stopped (not stopped with
   `rig down`) are resumed as `rig up` resumes them today, without a person running `rig up`.
   Exit: stop hc's core and the daemon with a two-seat team running; `rig daemon start` brings both seats back with
   their conversations, and mail queued while they were down arrives.
   End-to-end check: `RIGS_CLAUDE=~/bin/claude-router bun scripts/e2e-autorestore.ts` (shared setup in
   `scripts/e2e-lib.ts`; not run by `bun run check` or CI). Also checks that a team taken down with `rig down`
   stays dead after a daemon start.
3. **A window of its own.** Start with a spike: the phase 5 page in a bare Tauri window on Hyprland (Wayland) and on
   Mac. If WebKitGTK renders it badly or slowly on Wayland, stop and decide before going on (Electrobun or Electron
   are the fallbacks). Then the app with the `rig ui` sidecar and the daemon start above.
   Exit: on both platforms, with the daemon down, the app opens, starts the daemon, shows a running team as the
   browser does, and leaves no `rig ui` process behind when it quits; the daemon is still running.

   Spike result (Linux): Tauri 2.13.0 (tauri-build 2.8.0, CLI 2.13.0) with webkit2gtk 2.54.1 on Hyprland 0.56.2
   (Wayland, native, not XWayland), against a private daemon and a two-seat test team (`claude-router`). The bare
   window showed the whole page: seat list with live states (saw `idle` and `busy`), a seat's conversation, the
   message log, the send box and "Mail to you". I used it for about ten minutes: picked the team, opened a seat,
   sent it a message from the send box and watched the reply arrive on the next poll, scrolled a conversation of
   about seven turns and the log, and marked mail done. It rendered the same as Chromium on the same page (same
   fonts and layout, no tearing, flicker or blank frames) and felt as fast: scrolling and typing were smooth, and
   at idle the app used about 0.5% CPU (about 180 MB app process plus 270 MB web process). No env workaround was
   needed (`WEBKIT_DISABLE_DMABUF_RENDERER` was not set). Caveats: I had no pointer tool, so the window was driven
   with the keyboard only (`wtype`), and the conversations were short; the first build got a SIGKILL on a rustc (probably memory
   pressure; 3.5 GB was free) at the default job count and passed with `CARGO_BUILD_JOBS=4`. Screenshots: `/tmp/rigs-app-spike/window.png`
   (Tauri) and `/tmp/rigs-app-spike/browser.png` (Chromium, window 63 px narrower because of tiling). Mac: pending
   the owner (`docs/app.md`).

   Exit check (Linux): passed on 2026-12-11 (Hyprland 0.56.2) with `RIGS_CLAUDE=~/bin/claude-router bun scripts/e2e-app.ts`
   after `bun run build` in `packages/app`. Against a private daemon and a two-seat team, with the daemon stopped,
   the app started it, printed its `rig ui:` line, `/api/seats` listed both seats live, a screenshot of the window
   was taken, closing the window exited the app with no `rig ui` child left, and the daemon kept running. Mac:
   pending the owner (`docs/app.md`, "Mac check").
4. **Tray and notifications.** A tray icon that shows when anything needs the person, with a menu to open the window,
   jump to what needs them, and quit. Closing the window keeps the app in the tray. A native notification when a
   seat becomes `blocked` or `dead`, and when mail to the person arrives, once each; clicking it opens that seat or
   message. On Linux the tray needs a bar that shows tray icons (Waybar's `tray` module).
   Exit: a seat hitting a permission prompt, and a seat sending mail to the person, each raise one notification and
   change the tray icon on both platforms; when both are handled the icon goes back.

Out of phase 6: a native UI (see "Decisions so far"); Windows; code signing, notarization and auto-update; starting
the daemon at login; starting or stopping teams from the app; any feature the page doesn't have beyond mail to the
person.

## Risks

- **Herdr-core's API may not cover phase 0's needs.** That's why it's first.
- **Rediscovering OpenRig's edge cases.** Much of OpenRig's size is hard-won fixes. Use it as a checklist:
  - `packages/test-system/scenarios/`: each file is named for a class of bug.
  - `docs/reference/`: documents most failure modes, including the workspace-trust prompt on first launch,
    permission prompts during startup ("Startup attention"), compaction and resume behaviour, and hooks that can't
    find `node` on the PATH.
- **Claude Code hook behaviour can change between releases.** Pin the tested Claude Code version and keep the
  phase 1 race test as a regression test.
- **Seat state depends on Claude Code's OSC 7501 status reports and hc 0.1.x.** Both are young and less documented
  than hooks. Pin hc's version too; the race test covers both.

## Where to look in OpenRig

OpenRig is at <https://github.com/mvschwarz/openrig>; paths below are relative to its root. Read it for behaviour
and failure cases, not code to copy.

| Topic | Path |
|---|---|
| Overall map | `ARCHITECTURE.md` |
| Herdr integration (start of phase 0) | `docs/reference/herdr-app.md`; `grep -rli herdr packages/daemon/src packages/cli/src` |
| Per-seat `CLAUDE_CONFIG_DIR`, resume with the same folder | `packages/daemon/src/domain/claude-managed-launch.ts`, `claude-restart-in-place.ts`, `adapters/claude-resume.ts` |
| Runtime adapter interface | `packages/daemon/src/domain/runtime-adapter.ts`; smallest example `adapters/terminal-adapter.ts` |
| Claude Code launch, hooks, trust | `packages/daemon/src/adapters/claude-code-adapter.ts`, `domain/claude-activity-hooks.ts` |
| Message delivery (what to avoid) | `packages/daemon/src/domain/session-transport.ts`, `adapters/tmux.ts` |
| Wake and escalation for unread handoffs | `packages/daemon/src/domain/queue-wake-ladder.ts` |
| Known failure cases | `packages/test-system/scenarios/`, `docs/reference/getting-started.md` |

## Decisions so far

- Rebuild, don't fork. OpenRig is the reference.
- The CLI binary is `rig`, accepting the name collision with OpenRig's.
- Stack (2026-12-09): TypeScript on Bun, with Effect. Rust was considered and rejected: no real performance gain
  at this scale, and TypeScript keeps the daemon and the phase 5 chat UI on shared types and gives access to the
  Agent and MCP SDKs. Integrity comes from guardrails, applied from the first prototype so its code can be reused:
  - Turborepo over Bun workspaces, with packages under `packages/`.
  - Type checking with `tsrs` (the Rust port of the TypeScript 7 compiler) in strict mode.
  - oxlint with `@cloudflare/oxlint-config`, warnings as errors.
  - Vitest with `@effect/vitest`, run under Bun (`bun --bun vitest run`) so tests can use Bun-only APIs such as
    `bun:sqlite`.
  - oxfmt for formatting code and config (single quotes, 120 columns). Markdown is formatted by hand.
  - Effect Schema validates everything that crosses a boundary (hook input, socket messages, database rows).
  - Hooks and `rig` ship as `bun build --compile` binaries, so nothing depends on `PATH` inside a seat.
- Claude Code only, interactive by default.
- herdr-core (`hc`) is the terminal host, behind an interface, in a Rigs-owned `HC_SESSION`. A person views a
  seat with `hc attach`. Herdr 0.9.5 is the fallback (phase 0 passed on both). Seats launch with `no_parent` and
  `no_notify`, and the launch command removes every inherited `CLAUDE*` variable.
- Runtime adapters: `claude-code` and `terminal`.
- Phase 2 scope (2026-12-09): seats and sessions. Deferred: the Herdr fallback terminal host, until hc fails us
  (the interface already leaves room), and the `terminal` runtime adapter, until a non-Claude seat is needed.
  Capturing the Claude session id from `SessionStart` moves from phase 3 to phase 2.
- Phase 3 scope (2026-12-10): two slices, "run a team" then "agents handle their mail", each its own issue and
  inflow plan. Seat guidance is passed per launch with `--append-system-prompt`, built by the daemon for each seat,
  instead of managed blocks in `CLAUDE.md` files. Two seats can share one folder, and it matches passing hooks per
  launch. Rigs writes nothing into a seat's folder.
- Phase 4 scope (2026-12-10): two slices, "bring seats back" then "don't lose mail". Restore happens on request:
  `rig up` resumes a team's dead seats; the daemon never relaunches a seat on its own. Cut: replacing a session
  when its context fills (Claude Code compacts on its own, and guidance survives `/compact`, shown in phase 3
  slice B), and new liveness checks (hc's exit events, the startup reconcile and the waking timeout already catch
  dead seats).
- Hybrid delivery: hooks for busy seats, a confirmed-idle doorbell for idle seats.
- Seat state comes only from hc's turn and status events (2026-12-09). Hooks only carry mail; the `Stop` hook may
  hand over waiting mail early, but never changes state. The race is closed by applying arrivals and turn ends one
  at a time in SQLite transactions. Costs accepted: reliance on hc and Claude Code's OSC 7501 status (less
  documented than hooks; pin versions, and the race test guards it), and the Herdr fallback must supply turn
  events through the host interface.
- The doorbell is a fixed line on its own, safe to land after a person's stray draft; hc's draft protection
  handles a person mid-typing. Skipping the doorbell while a viewer is attached is open until we know whether hc
  reports attached viewers.
- No startup layout; Herdr handles viewing.
- Chat UI later, as phase 5.
- Phase 5 scope (2026-12-10): a local web page started by `rig ui`, a small Bun server that serves the page and
  relays to the daemon, which keeps its unix socket only. Two slices, "see the team" then "talk to a seat". It
  listens on localhost; other devices reach it through `tailscale serve`, and Rigs has no login code. A seat's
  conversation is read from Claude Code's transcript file (path stored from `SessionStart`), never written. Typed
  text reaches a seat as inbox mail. Cut: logins, multi-user, remote access beyond `tailscale serve`, starting
  teams or editing specs from the page, live streaming (poll instead), replacing the terminal. A desktop app is
  a later phase. The frontend stack is React with TSX, bundled by Bun through the Bun.serve HTML import; no
  router, state library, component kit or CSS framework.
- Desktop app (2026-12-11): Tauri 2 wrapping the phase 5 page. GPUI was rejected (no webview; a native rewrite
  would discard the phase 5 page and bring back Rust).
- Accounts: launch Claude through a configurable launcher that picks the account from the working folder, so a
  seat's account follows its folder by the same rules as everywhere else.
  A team spec may pin an account (`account: work` or `personal`, passed as `--work` or `--personal`), with an
  optional per-seat override. The daemon must remove any inherited `CLAUDE_CONFIG_DIR` from a seat's environment
  unless the spec pins one: the launcher lets an exported value win, so a daemon started from a personal session
  would otherwise push every seat onto the personal account. Restores (`claude --resume`) must use the
  same folder, because session transcripts are stored inside it. Rigs' own hooks are passed per launch, not written
  into either folder's settings.
- Worktrees are split by account, in one folder per account (`<account folder>/<repo>/<name>`). The work
  folder is in the launcher's list of work paths, so its seats route to the work account. Create them with plain
  `git worktree add` (not Claude Code's `EnterWorktree`, which always prompts for paths outside
  `.claude/worktrees/`). Each account's user settings grant Read and Edit on its own
  worktree folder and list it in `additionalDirectories`, so any seat can reach every worktree of its own account.
  Workspace trust follows the main repo, so trusting a project once covers all its worktrees.
