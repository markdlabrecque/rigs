# Rigs app

`packages/app` (`@rigs/app`) is a Tauri 2 app. For now it is a bare shell: one window, titled "Rigs", that loads the
page `rig ui` serves. The URL comes from the environment variable `RIGS_APP_URL`. The app does not start `rig ui`
or the daemon yet.

## Build

You need Bun, a Rust toolchain (`rustup`, stable), and the platform libraries:

- Linux: `webkit2gtk-4.1`, `gtk3`, `libsoup3` and `librsvg` (on Arch: `webkit2gtk-4.1 gtk3 libsoup3 librsvg`).
- Mac: the Xcode command line tools (`xcode-select --install`).

```sh
bun install
cd packages/app
bun run build
```

`bun run build` runs `tauri build --no-bundle` through the pinned `@tauri-apps/cli`, so it makes a runnable binary
and no installer. The binary is `packages/app/src-tauri/target/release/rigs-app`. The first build compiles about
400 crates; on a machine short of memory, `CARGO_BUILD_JOBS=4 bun run build` avoids the compiler being killed.

## Run

```sh
rig daemon start
rig ui
# rig ui: http://127.0.0.1:7420
RIGS_APP_URL=http://127.0.0.1:7420 packages/app/src-tauri/target/release/rigs-app
```

Without `RIGS_APP_URL`, or with a value that is not a URL, the app prints a message and exits with status 2.

## Mac spike (owner)

The Linux half is in `PLAN.md` (Phase 6, slice 3). The Mac half has not been done.

1. Build: `cd packages/app && bun run build`.
2. In another terminal, with the daemon running and a team up, run `rig ui` and note its URL.
3. From a terminal, run the built binary: `RIGS_APP_URL=http://127.0.0.1:7420 packages/app/src-tauri/target/release/rigs-app`.
4. Use the page in the window and in Safari side by side: pick a team, open a seat, send it a message, scroll a long
   conversation, mark mail done. Compare rendering and speed.
5. Report what looked or felt worse in the window than in the browser, or that nothing did.
