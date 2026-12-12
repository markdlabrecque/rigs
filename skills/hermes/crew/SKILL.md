---
name: crew
description: "Find the running Crew teams and send an instruction to a team's lead."
metadata:
  hermes:
    tags: [Crew, Agents, Messaging]
---

# Crew: list teams and message their leads

Use this to see which Crew teams are running, or to send an instruction to a team's lead. It drives the `crew` CLI.
Sending is one way: the lead's reply does not come back to you.

## 1. Check the daemon

Run `crew ps`. If it exits nonzero (it prints `crew: ps failed (daemon socket <path>): ...`), tell the person the Crew
daemon isn't running, and stop. Don't start it.

## 2. List the teams

`crew ps` prints one line per team (`<team>`, or `(no team)`), then one indented line per seat:

```
default
  lead@default idle queued=0 delivered=0 claimed=0 done=2
  planner@default busy queued=1 delivered=0 claimed=0 done=0
```

The state is one of `busy`, `idle`, `waking`, `blocked` or `dead`. No output means no seats.

A team's lead is the seat named `lead@<team>`. For each team, report whether it has a lead and the lead's state.
`dead` means the lead isn't live. A team with no `lead` seat has no lead: say so and send it nothing. Don't pick
another seat in its place.

## 3. Send to a lead

```
crew send lead@<team> '[from Hermes] <text>'
```

Pass the message as one single-quoted argument. Write each `'` inside the text as `'\''`. The text starts with
`[from Hermes]` so the lead knows who it is from and doesn't try to reply by mail.

On success it prints `<id> <state>` (state is `queued` or `delivered`): report both. On failure it prints
`crew: send failed: ...` and exits 1: report that error. Don't send again to retry unless asked.

## 4. Never

- Run `crew up`, `crew down`, `crew attach`, `crew inbox` or `crew daemon`.
- Send to any seat other than `lead@<team>`.
