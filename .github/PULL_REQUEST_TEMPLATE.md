<!--
Thanks for the pull request. One topic per pull request, please. Before you open it:
- the gates pass (`pnpm run check`), and so does this description (`pnpm run pr:check <this text in a file>`);
- you ran the change the way a server owner would, as the verify skill says (.claude/skills/verify/SKILL.md);
- you looked at the items REVIEW.md lists for what your diff touches (a reviewer reads them from main).
AI assistants: read AGENTS.md first. A pull request without before and after screenshots of every visible change, or a
new feature without its issue, is not merged, and only the contributor can supply them.
-->

## What changed

<!-- What a server owner will notice, and why. Name the issue: "Refs #123" (a new
feature needs one, where its design was agreed). -->

## How it was checked

<!-- What you ran and what you saw: the panel (from source or the PR image), the server types and versions, the
roles you signed in as, the browser and widths. Commands, log lines, numbers, before and after. -->

Verified: <!-- how: panel from source / PR image via compose, Docker Desktop or Linux, server types and versions, browser and widths, roles; or "CI gates only" -->
Not verified: <!-- what wasn't: a host, a loader, a role, a phone ("nothing left" is a fine answer) -->

## Screenshots

<!-- Every visible change, before and after: dark and light, desktop and phone width. Test servers and made-up names
only. A new message or a changed label counts. Nothing on screen at all? Replace the table with
"Screenshots: none (why)" and show the proof (logs, test output). How: CONTRIBUTING.md#screenshots -->

| Before | After |
| ------ | ----- |
|        |       |

## AI

<!-- Which AI Rulebook row it followed (https://github.com/anefzaoui/ai-rulebook/tree/main/agents/roles), read fresh
from there: feature-builder, bug-fixer, docs-writer, ... or "none (no AI used)". -->

Rulebook:

## Checklist

- [ ] README.md and the pages in `docs/` that describe this behaviour say the new truth
- [ ] ROADMAP.md moves its item (or adds it)
- [ ] A note for CHANGELOG.md in this description, in the words a server owner would use (the release pull request
      collects them)
- [ ] AI-assisted? Said so here, with the tool's `Co-Authored-By` lines kept (see AI-DECLARATION.md)
