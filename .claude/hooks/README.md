# Hooks

`guard.py` and `on_stop.py` are copied unmodified from the kit of the
[AI Rulebook](https://github.com/anefzaoui/ai-rulebook/tree/main/kit) by Ahmed Nefzaoui
([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)), at commit
`77446639b33d0d2eb952c990d43f4c13ed848109`. To update them, copy both files again and change the
commit here; a fix goes to the Rulebook first. `run.js` is this project's: it finds a Python 3.

| File | What it does |
|---|---|
| `guard.py` | Refuses, before it runs, what can't be undone: `git stash`, discarding uncommitted work, force pushes, merges, reading secrets, wildcard and relative deletes, edits to the files that decide what passes. Its settings: [`../guard.json`](../guard.json). |
| `on_stop.py` | In a cloud or VM session (or with `GUARD_STOP=1`), runs `scripts/check.sh` when the agent tries to finish and sends it back while that fails, three times at most. |

The maintainer's own sessions may do some of what the guard refuses (merge, change CI). They say so in
their `.claude/settings.local.json`, which git ignores, never in `guard.json`:

```json
{ "env": { "GUARD_ALLOW": "merge,protected-path" } }
```
