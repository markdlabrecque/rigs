# Crew app

`packages/app` (`@crew/app`) is a Tauri 2 app: one window, titled "Crew", on the page `crew ui` serves. The `crew`
CLI is bundled as a Tauri sidecar (`bundle.externalBin`, shell permission scoped to it). On start the app runs
`crew daemon start` and waits for it, then runs `crew ui` with `CREW_UI_PORT=0`, reads its `crew ui: http://127.0.0.1:<port>`
line, prints that line to its own stdout and opens the window on that URL. Closing the window only hides it; the app
keeps running in the tray. When the app quits (Quit in the tray menu) it kills the `crew ui` child. The daemon is never
stopped. If `crew daemon start` exits non-zero, the app prints its stderr and exits 1 without a window.

Both sidecars get the app's environment unchanged (`HC_SESSION`, `CREW_SOCKET`, `CREW_STATE_DIR`, `CREW_DAEMON` and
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

`bun run build` builds the `crew` CLI, copies it to `src-tauri/binaries/crew-<host target triple>` (git-ignored), then
runs the pinned `@tauri-apps/cli`: `tauri build --no-bundle` on Linux (a runnable binary, no installer) and
`tauri build --bundles app` on Mac (the `.app` bundle under `target/release/bundle/macos/`).
The binary is `packages/app/src-tauri/target/release/crew-app`, with the sidecar `crew` beside it (keep them together). The first build compiles about
400 crates; on a machine short of memory, `CARGO_BUILD_JOBS=4 bun run build` avoids the compiler being killed.

## Run

Launch it from a shell, so it inherits the environment:

```sh
packages/app/src-tauri/target/release/crew-app
```

On Linux that is a terminal, or Hyprland's launcher if the session environment is already right. On Mac run the
binary inside the app bundle (`Contents/MacOS/<name>`) from a terminal: `open -a` and the Dock don't pass the shell
environment. Closing the window hides it and leaves the app in the tray (the menu bar on Mac); Quit in the tray
menu quits the app and its `crew ui`. The daemon keeps running either way (`crew daemon stop` stops it).

## Tray and notifications

The tray icon changes when anything needs the person: a seat that is `blocked` or `dead`, or unhandled mail to
`user`. When both are handled it changes back. Its menu has "Open Crew", "Show what needs you" and "Quit". The app
raises one native notification for each seat that becomes `blocked` or `dead` and for each new mail to the person.
Turn ends and mail between seats don't notify. Clicking a notification opens that seat or message.

Limits on Linux:

- The tray needs a StatusNotifierItem tray host: Omarchy shell's tray, or Waybar's `tray` module. Without one the
  app still runs and notifies, but there is no icon, so closing the window leaves nothing to click to bring it back.
- Notification clicks need a notification server that sends the `default` action when the notification is clicked.
  Omarchy shell's does; other servers vary.
- On Wayland, focusing a window that is already open behind others may only mark it urgent instead of raising it.
- Clicking a notification is checked by hand. `scripts/e2e-tray.ts` checks the rest on Linux: the tray item, close
  to tray, one notification for a permission prompt and one for mail to the person (counted with `dbus-monitor`),
  the icon change and change back, and Quit from the tray menu.

```sh
CREW_CLAUDE=~/bin/claude-router bun scripts/e2e-tray.ts
```

It shows real notifications on screen. The seat's account must not auto-approve a Bash `touch` (see the script's
header).

## Mac check (owner)

1. Build: `cd packages/app && bun run build`.
2. Stop the daemon: `crew daemon stop`.
3. From a terminal, run the binary inside the bundle: `packages/app/src-tauri/target/release/bundle/macos/Crew.app/Contents/MacOS/crew-app`.
4. With a team running, check the window shows it as the browser does.
5. With the app running, close the window. The app stays in the menu bar.
6. Make a seat hit a permission prompt, and make a seat send mail to the person (`crew send user ...` from a seat).
   You should see one notification for each, and the menu bar icon should change.
7. Click one notification: the app opens that seat or message.
8. Handle both (answer the prompt, mark the mail done on the page). The icon goes back.
9. Quit from the menu bar icon's menu.
10. Check `pgrep -fl 'crew ui'` prints nothing and `crew ps` still answers.
