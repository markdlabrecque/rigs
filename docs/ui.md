# crew ui

`crew ui` serves a web page for the team: the seats and their states, one seat's conversation, and the team's
message log. It is a small Bun server that relays to the daemon's unix socket, so start the daemon first
(`crew daemon start`). The page polls every second or two.

```sh
crew ui
# crew ui: http://127.0.0.1:7420
```

## Mail to you

The page always shows a "Mail to you" section, whichever team is picked. It lists the open mail that seats sent
to `user` (`crew send user ...`), with each sender and body. Press Done on a message to mark it done; it leaves
the list on the next poll. Done mail is not shown.

## Port

The port comes from `CREW_UI_PORT` (default 7420):

```sh
CREW_UI_PORT=8080 crew ui
```

## Localhost only

`crew ui` listens on `127.0.0.1` and nothing else. Crew has no login code, so do not expose the port directly.
To use the page from another device, publish it to your tailnet over HTTPS with `tailscale serve`.

## Reaching it through tailscale serve

With `crew ui` running on port 7420:

```sh
tailscale serve --bg https / http://127.0.0.1:7420
tailscale serve status
```

`status` prints the HTTPS URL (`https://<machine>.<tailnet>.ts.net`). Only devices on your tailnet can open it.
Stop publishing with `tailscale serve reset`.

## Manual check

1. Start the daemon and a team (`crew daemon start`, `crew up <spec>`), then `crew ui`.
2. Run `tailscale serve --bg https / http://127.0.0.1:7420`.
3. On another device on the tailnet, open the URL from `tailscale serve status`.
4. You should see the team and its seats, with states that update. Open a seat, type a message in its
   box and press Send. The message shows in the log from `user`, and the seat's reply shows in its conversation.
5. Ask a seat to run `crew send user hello`. The message appears under "Mail to you"; press Done and it goes away.

`bun scripts/e2e-ui.ts` checks the server itself against real seats; the tailscale step stays manual.
