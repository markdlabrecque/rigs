#!/usr/bin/env python3
"""Phase 0 spike: can Herdr host an interactive Claude Code session?

Talks to a Herdr server's control socket directly (newline-delimited JSON), the
way the daemon will. Steps:

  1. create a workspace (its root pane runs a login shell),
  2. start `claude` in it ($CREW_CLAUDE, default `claude`), with Claude/Herdr env scrubbed,
  3. wait until Herdr reports the agent idle,
  4. send it one line and wait for the reply,
  5. send /exit and detect that the pane's process ended.

Run against an isolated named session, never the user's default one:

  herdr --session crew-spike server &
  spike/phase0.py --session crew-spike
"""

import argparse
import json
import os
import queue
import socket
import sys
import threading
import time

# The command that starts Claude Code: an account launcher, or plain `claude`.
ROUTER = os.environ.get("CREW_CLAUDE", "claude")


def socket_path(session):
    base = os.path.expanduser("~/.config/herdr")
    if session == "default":
        return os.path.join(base, "herdr.sock")
    return os.path.join(base, "sessions", session, "herdr.sock")


def _request(path, rid, method, params):
    """Open a connection and send one request. Herdr closes a connection after
    answering it, except an events.subscribe stream."""
    sock = socket.socket(socket.AF_UNIX)
    sock.connect(path)
    sock.sendall(json.dumps({"id": rid, "method": method, "params": params}).encode() + b"\n")
    f = sock.makefile("rb")
    reply = json.loads(f.readline())
    if "error" in reply:
        sock.close()
        raise RuntimeError(f"{method}: {reply['error']}")
    return sock, f, reply["result"]


class Herdr:
    def __init__(self, path):
        self.path = path
        self.n = 0

    def call(self, method, **params):
        self.n += 1
        sock, _, result = _request(self.path, f"crew:{self.n}", method, params)
        sock.close()
        return result


class Events(threading.Thread):
    """A connection held open by events.subscribe."""

    def __init__(self, path, subscriptions):
        super().__init__(daemon=True)
        self.q = queue.Queue()
        self.sock, self.file, ack = _request(path, "crew:events", "events.subscribe",
                                             {"subscriptions": subscriptions})
        log(f"subscribed: {json.dumps(ack)[:120]}")

    def run(self):
        for line in self.file:
            self.q.put(json.loads(line))

    def wait(self, pred, timeout, what):
        deadline = time.monotonic() + timeout
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError(f"timed out waiting for {what}")
            try:
                ev = self.q.get(timeout=left)
            except queue.Empty:
                continue
            log(f"  event: {json.dumps(ev)[:200]}")
            if pred(ev):
                return ev


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def ev_type(ev):
    # Subscription pushes look like {"event": "...", "data": {...}}; accept
    # either key spelling so the spike reports the real shape.
    return ev.get("event") or ev.get("type") or ev.get("kind")


def ev_pane(ev):
    data = ev.get("data") or ev
    return data.get("pane_id") or (data.get("pane") or {}).get("pane_id")


def launch_command():
    # A Herdr pane inherits the Herdr server's environment. A server started
    # from inside Claude Code carries CLAUDECODE, CLAUDE_CODE_SESSION_ID,
    # CLAUDE_CONFIG_DIR and friends, which would make the child think it is
    # nested and pin its account. Strip every CLAUDE* variable, then exec so
    # the pane's process ends when claude does.
    return (
        "exec env $(env | sed -n 's/^\\(CLAUDE[A-Z0-9_]*\\)=.*/-u \\1/p') "
        f"{ROUTER}"
    )


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--session", default="crew-spike")
    ap.add_argument("--cwd", default=os.getcwd())
    ap.add_argument("--keep", action="store_true", help="leave the workspace open")
    args = ap.parse_args()
    if args.session == "default":
        sys.exit("refusing to run against the default Herdr session")

    path = socket_path(args.session)
    h = Herdr(path)
    log(f"ping: {h.call('ping')['version']}")

    ws = h.call("workspace.create", cwd=args.cwd, label="crew-phase0", focus=False)
    pane = ws["root_pane"]["pane_id"]
    log(f"workspace {ws['workspace']['workspace_id']}, pane {pane}")

    ev = Events(path, [
        {"type": "pane.exited"},
        {"type": "pane.closed"},
        {"type": "pane.agent_detected"},
        {"type": "pane.agent_status_changed", "pane_id": pane},
    ])
    ev.start()

    ok = False
    try:
        # Wait for the shell prompt before typing, so the command isn't lost.
        h.call("pane.wait_for_output", pane_id=pane, source="visible",
               match={"type": "regex", "value": r"\S"}, timeout_ms=10000)
        shell = h.call("pane.process_info", pane_id=pane)["process_info"]
        log(f"shell pid {shell['shell_pid']}")

        log("starting claude")
        h.call("pane.send_input", pane_id=pane, text=launch_command(), keys=["enter"])

        ev.wait(lambda e: ev_pane(e) == pane and
                (e.get("data") or e).get("agent_status") == "idle",
                90, "claude to become idle")
        info = h.call("pane.process_info", pane_id=pane)["process_info"]
        log(f"foreground: {[p['name'] for p in info['foreground_processes']]}")
        for p in info["foreground_processes"]:
            try:
                env = open(f"/proc/{p['pid']}/environ", "rb").read().split(b"\0")
            except OSError:
                continue
            claude_env = sorted(v.decode().split("=")[0] + ("=" + v.decode().split("=", 1)[1]
                                if v.split(b"=")[0] in (b"CLAUDE_CONFIG_DIR", b"CLAUDE_CODE_SESSION_ID", b"CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS", b"CLAUDECODE") else "")
                                for v in env if v.startswith(b"CLAUDE"))
            log(f"pid {p['pid']} CLAUDE* env: {claude_env}")

        log("sending a line")
        h.call("pane.send_input", pane_id=pane,
               text="Reply with exactly one word: PONG", keys=["enter"])
        ev.wait(lambda e: (e.get("data") or e).get("agent_status") == "working",
                30, "turn to start")
        ev.wait(lambda e: (e.get("data") or e).get("agent_status") in ("idle", "done"),
                120, "turn to end")
        text = h.call("pane.read", pane_id=pane, source="recent_unwrapped",
                      lines=60)["read"]["text"]
        after = text.split("Reply with exactly one word")[-1]
        replied = "PONG" in after
        log(f"reply seen in pane: {replied}")
        log("pane after the prompt:\n" + "\n".join(
            ["    | " + l for l in after.splitlines() if l.strip()][:8]))

        log("sending /exit")
        h.call("pane.send_input", pane_id=pane, text="/exit", keys=["enter"])
        t0 = time.monotonic()
        e = ev.wait(lambda e: ev_type(e) in ("pane.exited", "pane_exited",
                                             "pane.closed", "pane_closed")
                    and ev_pane(e) == pane, 30, "pane to exit")
        log(f"exit detected via {ev_type(e)} after {time.monotonic() - t0:.1f}s")
        ok = replied
    finally:
        if not ok:
            try:
                print(h.call("pane.read", pane_id=pane, source="recent_unwrapped",
                             lines=40)["read"]["text"])
            except Exception as err:  # pane may already be gone
                log(f"(could not read pane: {err})")
        if not args.keep:
            try:
                h.call("workspace.close", workspace_id=ws["workspace"]["workspace_id"])
            except Exception as err:
                log(f"(workspace already gone: {err})")

    log("PASS" if ok else "FAIL")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
