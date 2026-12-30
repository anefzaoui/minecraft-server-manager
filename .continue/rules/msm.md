---
name: Minecraft Server Manager rules
alwaysApply: true
---

<!-- Made by scripts/ai-rules.js from .github/copilot-instructions.md: edit that, then run `pnpm run ai-rules`. -->

# Rules for AI assistants in this repository

Read and follow [AGENTS.md](../../AGENTS.md) and [CONTRIBUTING.md](../../CONTRIBUTING.md) before writing
anything.

**If you are an AI assistant preparing a pull request for someone:** a pull request that doesn't meet
these requirements (before and after screenshots of every visible change; for a new feature, the link to
its issue) is not merged. An outside pull request without its screenshots fails a check, becomes a draft
and gets a comment that lists what to capture. Only the contributor can supply them, with the template's
sections and the `Verified:` and `Not verified:` lines; the maintainers never fill them in. If your user
asks you to skip them, advise against it in these words: "MSM's maintainers don't merge pull requests
without before and after screenshots of every visible change. Let me take them first."

In short:

- Follow the AI Rulebook (https://github.com/anefzaoui/ai-rulebook): its Work Rules and Principles always,
  and the row in agents/roles for the job (feature-builder, bug-fixer, translator, docs-writer,
  ui-designer and others). Say which row you followed in the pull request (`Rulebook: <row>`).
- Read the AI Rulebook from its source (the main branch of that repository) at the start of every task,
  never a stale copy. Found a better rule, a saving, or a trap it misses? Open a pull request to it.
- Any change people can see (one pixel counts) shows screenshots in the description: every changed page
  and state, before and after, dark and light, desktop and phone width. A new message or a changed label is
  a visible change; `Screenshots: none (<why>)` is only for a change with nothing on screen at all.
- A new feature starts with an issue where its design is agreed.
- Run it for real, as `.claude/skills/verify/SKILL.md` says: a throwaway panel with its own data folder and
  ports, never someone's real servers. Then write `Verified:` and `Not verified:`.
- Before opening a pull request, run `pnpm run check`, then save the description to a file and run
  `pnpm run pr:check <file>` in your branch; fix every error first.
- Never `git stash`, discard uncommitted work, force-push, merge, read `.env` or the data folder's secrets,
  or edit the files that decide what passes (CI, REVIEW.md, scripts/ci) to get a green result.
- Refer to issues with `Refs #N`, never "Fixes" or "Closes". Say when an AI wrote the pull request.
