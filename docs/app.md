# Rigs app

`packages/app` (`@rigs/app`) is a Tauri 2 app: one window, titled "Rigs", on the page `rig ui` serves. The `rig`
CLI is bundled as a Tauri sidecar (`bundle.externalBin`, shell permission scoped to it). On start the app runs
`rig daemon start` and waits for it, then runs `rig ui` with `RIGS_UI_PORT=0`, reads its `rig ui: http://127.0.0.1:<port>`
line, prints that line to its own stdout and opens the window on that URL. When the app quits (window closed on
Linux, Cmd-Q on Mac) it kills the `rig ui` child. The daemon is never stopped. If `rig daemon start` exits non-zero,
the app prints its stderr and exits 1 without a window.

Both sidecars get the app's environment unchanged (`HC_SESSION`, `RIGS_SOCKET`, `RIGS_STATE_DIR`, `RIGS_DAEMON` and
so on), so the app must be launched from a shell that has it.

## Build

You need Bun, a Rust toolchain (`rustup`, stable), and the platform libraries:

- Linux: `webkit2gtk-4.1`, `gtk3`, `libsoup3` and `librsvg` (on Arch: `webkit2gtk-4.1 gtk3 libsoup3 librsvg`).
- Mac: the Xcode command line tools (`xcode-select --install`).

```sh
bun install
cd packages/app
bun run build
```

`bun run build` builds the `rig` CLI, copies it to `src-tauri/binaries/rig-<host target triple>` (git-ignored), then
runs the pinned `@tauri-apps/cli`: `tauri build --no-bundle` on Linux (a runnable binary, no installer) and
`tauri build --bundles app` on Mac (the `.app` bundle under `target/release/bundle/macos/`).
The binary is `packages/app/src-tauri/target/release/rigs-app`, with the sidecar `rig` beside it (keep them together). The first build compiles about
400 crates; on a machine short of memory, `CARGO_BUILD_JOBS=4 bun run build` avoids the compiler being killed.

## Run

Launch it from a shell, so it inherits the environment:

```sh
packages/app/src-tauri/target/release/rigs-app
```

On Linux that is a terminal, or Hyprland's launcher if the session environment is already right. On Mac run the
binary inside the app bundle (`Contents/MacOS/<name>`) from a terminal: `open -a` and the Dock don't pass the shell
environment. Closing the window quits the app and its `rig ui`; the daemon keeps running (`rig daemon stop` stops it).

## Mac check (owner)

1. Build: `cd packages/app && bun run build`.
2. Stop the daemon: `rig daemon stop`.
3. From a terminal, run the binary inside the bundle: `packages/app/src-tauri/target/release/bundle/macos/Rigs.app/Contents/MacOS/rigs-app`.
4. With a team running, check the window shows it as the browser does.
5. Quit with Cmd-Q.
6. Check `pgrep -fl 'rig ui'` prints nothing and `rig ps` still answers.
