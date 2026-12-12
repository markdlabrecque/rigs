# Crew

A team of interactive Claude Code agents that message each other through a daemon. See [PLAN.md](PLAN.md).

## Hermes

Link the skill into Hermes, from this repo's main checkout:

```
ln -s "$PWD/skills/hermes/crew" ~/.hermes/skills/crew
```

In a new Hermes session, `hermes skills list` shows `crew`.

## Moving from Rigs

Crew was called Rigs, with the CLI `rig`. Do these steps in order on a machine that ran Rigs:

1. Stop the old daemon: `rig daemon stop`.
2. End the old seats with `HC_SESSION=rigs hc server stop`. This keeps their Claude sessions, so they can resume.
3. Pull, then `bun run build`.
4. Replace the `~/bin` links `rig`, `rig-hook` and `rigs-daemon` with `crew`, `crew-hook` and `crew-daemon`.
5. Rename any exported `RIGS_*` variables to `CREW_*` (for example `RIGS_CLAUDE` becomes `CREW_CLAUDE`).
6. Relink the Hermes skill to `skills/hermes/crew` (see Hermes above), and remove the old `~/.hermes/skills/rigs` link.
7. Run `crew daemon start`. It moves `~/.local/state/rigs` to `~/.local/state/crew`.
8. Run `crew up <team spec>` for each team. It resumes the team's seats with their old Claude sessions.
9. If you use the desktop app, rebuild it (see [docs/app.md](docs/app.md)).

Renaming the GitHub repository and the checkout folder is done by hand.
