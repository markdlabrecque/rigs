# Rigs

A small rebuild of OpenRig: a team of interactive Claude Code agents, hosted in Herdr, messaging each other through
a daemon. Read `PLAN.md` first. It holds the scope, the message delivery design, the phases and the decisions
made so far. Don't reopen a listed decision without a reason.

Current status: phase 0 passed on Herdr 0.9.5 and herdr-core (see its Result in `PLAN.md`; spikes in `spike/`).
Terminal host: herdr-core, viewed with `hc attach`. Next is phase 1
(messaging spike). `CURRENT.md` says where work stands.

## Checks

TypeScript on Bun with Effect, in a Turborepo workspace (`packages/*`). Run `bun run check` before every commit. It
checks formatting with oxfmt (`bun run format` fixes it), lints with oxlint (Cloudflare's preset, warnings as
errors), type checks with `tsrs` and runs Vitest under Bun. Don't weaken a rule or a compiler flag to get a change
through: fix the code, or raise the rule with me.

## Reference

OpenRig is at <https://github.com/mvschwarz/openrig>; `CLAUDE.local.md` says where it's checked out.
`PLAN.md` ("Where to look in OpenRig") maps topics to files. Use it to learn behaviour and failure cases.
This is a rebuild, not a fork: don't copy its code wholesale.

## Accounts and worktrees

Rigs is built for a setup with two Claude Code accounts (personal and work), each with its own config folder
(`CLAUDE_CONFIG_DIR`), and a launcher that picks the account from the working folder. An exported
`CLAUDE_CONFIG_DIR` overrides the launcher. Worktrees are kept in one folder per account and created with plain
`git worktree add`, not Claude Code's `EnterWorktree` (which always prompts for paths outside `.claude/worktrees/`).
Workspace trust follows a repo's main checkout, so trusting a project once covers its worktrees.
`CLAUDE.local.md` (not committed) has this machine's paths.
