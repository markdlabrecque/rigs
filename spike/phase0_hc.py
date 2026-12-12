#!/usr/bin/env python3
"""Phase 0 spike on herdr-core (hc): the same test as phase0.py, through hc's socket.

Steps:

  1. start `claude` ($CREW_CLAUDE, default `claude`) in a new hc terminal, with every
     inherited CLAUDE* variable removed,
  2. wait for Claude's own idle report (OSC 7501, relayed by hc as a status event),
  3. send one line with terminal.send and wait for the reply,
  4. send /exit and detect the `finished` event,
  5. start a second claude, kill -9 it, and detect that as well.

Run against an isolated core, never the default one:

  HC_SESSION=crew-spike hc server start
  spike/phase0_hc.py --session crew-spike
"""

import argparse
import json
import os
import queue
import signal
import socket
import sys
import threading
import time

# The command that starts Claude Code: an account launcher, or plain `claude`.
ROUTER = os.environ.get("CREW_CLAUDE", "claude")


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def socket_path(session):
    return f"/run/user/{os.getuid()}/herdr-core/{session}.sock"


class Rpc:
    """JSON-RPC 2.0, one message per line. A connection serves many requests."""

    def __init__(self, path):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.connect(path)
        self.file = self.sock.makefile("rb")
        self.n = 0
        self.call("hello", generation=1)

    def call(self, method, **params):
        self.n += 1
        msg = {"jsonrpc": "2.0", "id": self.n, "method": method, "params": params}
        self.sock.sendall(json.dumps(msg).encode() + b"\n")
        while True:
            reply = json.loads(self.file.readline())
            if reply.get("id") == self.n:
                break
        if "error" in reply:
            raise RuntimeError(f"{method}: {reply['error']}")
        return reply["result"]


class Events(threading.Thread):
    """A second connection held by events.subscribe."""

    def __init__(self, path, **filters):
        super().__init__(daemon=True)
        self.rpc = Rpc(path)
        self.q = queue.Queue()
        snap = self.rpc.call("events.subscribe", **filters)
        log(f"subscribed at seq {snap.get('seq')}")

    def run(self):
        for line in self.rpc.file:
            msg = json.loads(line)
            if msg.get("method") == "event":
                self.q.put(msg["params"])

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
            log(f"  event {ev['terminal']} {ev['type']}: {json.dumps(ev['data'])[:120]}")
            if pred(ev):
                return ev


def status_is(*states):
    return lambda e: e["type"] == "status" and (e["data"].get("status") or {}).get("state") in states


def is_finished(e):
    return e["type"] == "finished"


def launch_line():
    # The core's environment is whatever its starter had. Remove every CLAUDE*
    # variable so the seat isn't treated as nested in, or pinned to the
    # account of, the session that started the core. exec so that the
    # terminal's program is claude itself.
    return (
        "exec env $(env | sed -n 's/^\\(CLAUDE[A-Z0-9_]*\\)=.*/-u \\1/p') "
        f"{ROUTER}"
    )


def start_claude(rpc, path, cwd, name):
    # A terminal filter needs an existing terminal, so filter on a label set
    # at launch. A daemon would subscribe to its whole team the same way.
    ev = Events(path, labels={"crew-seat": name})
    ev.start()
    t0 = time.monotonic()
    run = rpc.call("terminal.run", line=launch_line(), cwd=cwd, name=name,
                   labels={"crew-seat": name}, no_parent=True, no_notify=True)
    addr = run.get("address") or run.get("terminal", {}).get("address")
    log(f"{name}: started as {addr}: {json.dumps(run)[:160]}")
    ev.wait(status_is("idle"), 60, f"{name} to report idle")
    log(f"{name}: idle reported after {time.monotonic() - t0:.1f}s")
    # That first idle arrives before claude is even the foreground process, so
    # it isn't readiness. Crew will use the SessionStart hook; the spike waits
    # for claude to be in the foreground and then relies on terminal.send.
    while True:
        fg = rpc.call("terminal.get", terminal=name).get("foreground") or {}
        if fg.get("name") == "claude":
            break
        if time.monotonic() - t0 > 30:
            raise TimeoutError("claude never reached the foreground")
        time.sleep(0.2)
    log(f"{name}: claude in foreground (pid {fg['pid']}) after {time.monotonic() - t0:.1f}s")
    return ev


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--session", default="crew-spike")
    ap.add_argument("--cwd", default=os.getcwd())
    args = ap.parse_args()
    if args.session == "default":
        sys.exit("refusing to run against the default hc core")

    path = socket_path(args.session)
    rpc = Rpc(path)
    log(f"core: {rpc.call('server.status')['version']}")

    ok = False
    started = []
    try:
        # 1-4: start, send a line, exit.
        name = "crew-p0"
        started.append(name)
        ev = start_claude(rpc, path, args.cwd, name)
        t = rpc.call("terminal.get", terminal=name)
        log(f"foreground: {t['foreground']['name']} pid {t['foreground']['pid']}")

        t0 = time.monotonic()
        sent = rpc.call("terminal.send", terminal=name,
                        text="Reply with exactly one word: PONG", wait=True, timeout=120)
        log(f"send --wait returned after {time.monotonic() - t0:.1f}s: {json.dumps(sent)[:200]}")
        screen = rpc.call("terminal.read", terminal=name, lines=0)
        text = screen.get("text") if isinstance(screen, dict) else screen
        replied = "PONG" in text.split("Reply with exactly one word")[-1]
        log(f"reply seen on screen: {replied}")

        t0 = time.monotonic()
        rpc.call("terminal.send", terminal=name, text="/exit")
        e = ev.wait(is_finished, 30, "exit")
        log(f"exit detected after {time.monotonic() - t0:.1f}s: {e['data']}")

        # 5: a crash. kill -9 the claude process.
        crash = "crew-p0-crash"
        started.append(crash)
        ev2 = start_claude(rpc, path, args.cwd, crash)
        pid = rpc.call("terminal.get", terminal=crash)["foreground"]["pid"]
        t0 = time.monotonic()
        os.kill(pid, signal.SIGKILL)
        e = ev2.wait(is_finished, 30, "crash")
        log(f"crash detected after {time.monotonic() - t0:.1f}s: {e['data']}")
        crashed = e["data"].get("signal") is not None or e["data"].get("reason") != "exited"

        ok = replied and crashed
    finally:
        for name in started:
            try:
                rpc.call("terminal.kill", terminal=name)
            except Exception:
                pass
            try:
                rpc.call("terminal.rm", terminal=name)
            except Exception as err:
                log(f"(rm {name}: {err})")

    log("PASS" if ok else "FAIL")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
