#!/usr/bin/env python3
"""guard: block, every time, the agent actions a prompt can only ask an agent not to take.

What it does
  Reads one tool call and refuses it when it breaks a rule that must hold every time: a rule whose
  mistake can't be taken back (lost work, a secret in a transcript, a merge) or one that agents broke
  even though their brief said not to. Each refusal says which rule, why, and what to do instead, so
  the agent can carry on the right way.

  Rules (ids in brackets; `allow` in the config turns one off for a role that needs it):
  [stash]           git stash: the stash list is shared by every checkout of a repository.
  [discard-work]    git reset --hard, clean -f, checkout -- / checkout ., restore without --staged:
                    they throw away uncommitted work with no way back.
  [force-push]      git push --force / -f / --force-with-lease / +ref: rewrites shared history.
  [skip-hooks]      --no-verify, commit.gpgsign=false: skips the project's own checks.
  [merge]           gh pr merge, gh api .../merge, git merge into main: merging is the coordinator's act.
  [closing-word]    a commit message with "Fixes #N" / "Closes #N" / "Resolves #N": closing an issue
                    is the maintainer's act. Write "Refs #N".
  [env-dump]        env, printenv, set, export -p, declare -x/-p, Get-ChildItem env: and the like:
                    they print every secret in the environment.
  [process-args]    process listings with command lines (ps aux, ps -ef, wmic ... commandline,
                    Win32_Process ... CommandLine): a secret passed as an argument would be printed.
  [secret-read]     reading a configured secret path (by the file tools or cat/type/Get-Content/...).
  [wildcard-delete] a delete with a wildcard, a delete through find -delete or xargs: it can hit
                    files the agent did not create.
  [relative-delete] a delete by a relative path: it resolves against whatever folder the shell is in.
  [outside-workspace] a write, edit or delete outside the configured workspace.
  [protected-path]  a write or edit to a file that decides what passes (tests, check script, CI,
                    hooks, settings, review checklist): fix the work, not the check.
  [kill-by-name]    pkill, killall, taskkill /IM, Stop-Process -Name: can stop other people's
                    processes. Stop by the process id you started.
  [alias-name]      a PowerShell function or variable-invoked helper named after a built-in alias
                    (cli, rd, rm, del, sc, ri, mv...): the alias runs instead.
  [public-bind]     a server started on 0.0.0.0 or ::: test servers listen on 127.0.0.1 only.

  It reads what the command says, not what a program does once it runs: a script that writes a
  protected file or reads a secret gets past it. The sandbox, a separate machine and CI catch those.

Config (all optional), JSON at $GUARD_CONFIG, else <project>/.claude/guard.json:
  {"workspace": "/abs/root",                      writes and deletes must stay inside it
   "protected": ["tests/acceptance/**", "scripts/check.sh", ".claude/**", ".github/workflows/**"],
   "secrets":   [".env", ".env.*", "~/.ssh/**", "~/.aws/**"],
   "allow":     ["merge"]}                         rule ids this role may break
  Environment overrides: GUARD_WORKSPACE, GUARD_ALLOW (comma-separated ids).

Usage
  As a Claude Code PreToolUse hook (matcher: Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|Read):
      python3 guard.py --hook            reads the hook's JSON on stdin
  For any other tool or a git hook:
      python3 guard.py --command "git stash pop"
      python3 guard.py --write path/to/file

Exit codes: 0 allowed, 2 refused (the reason is on stderr; Claude Code shows it to the agent),
  1 the guard itself failed (bad input). Changes nothing. No network.
"""
import argparse
import fnmatch
import json
import os
import re
import shlex
import sys

HOME = os.path.expanduser("~")

DEFAULT_PROTECTED = [
    "tests/acceptance/**", "scripts/check.sh", ".claude/hooks/**", ".claude/settings*.json",
    ".claude/guard.json", ".github/workflows/**", ".github/CODEOWNERS", "REVIEW.md",
]
DEFAULT_SECRETS = [".env", ".env.*", "**/.env", "**/.env.*", "~/.ssh/**", "~/.aws/**",
                   "~/.config/gh/hosts.yml", "~/.netrc", "~/.git-credentials"]

# PowerShell's built-in aliases that have shadowed helpers in real runs, plus the common rest.
PS_ALIASES = {
    "cli", "clc", "clear", "cls", "cp", "cpi", "del", "dir", "echo", "erase", "gc", "gci", "gl", "gm",
    "gp", "gps", "gsv", "h", "history", "kill", "ls", "md", "mi", "mount", "move", "mv", "ni", "nv",
    "popd", "ps", "pushd", "pwd", "r", "rd", "ren", "ri", "rm", "rmdir", "rni", "rnp", "rp", "rv", "sc",
    "set", "si", "sl", "sleep", "sort", "sp", "spps", "start", "sv", "tee", "type", "where", "write",
}

DELETERS = {"rm", "rmdir", "del", "erase", "rd", "ri", "remove-item", "unlink", "shred"}
READERS = {"cat", "type", "get-content", "gc", "head", "tail", "less", "more", "bat", "sed", "awk",
           "grep", "rg", "strings", "xxd", "od", "base64", "source", ".", "cp", "copy", "copy-item",
           "scp", "curl", "nl", "sort", "uniq", "diff"}
SHELLS = {"bash", "sh", "zsh", "dash", "powershell", "powershell.exe", "pwsh", "pwsh.exe", "cmd",
          "cmd.exe"}
SHELL_FLAGS = {"-c", "-command", "/c", "/k", "-encodedcommand"}


class Refusal(Exception):
    def __init__(self, rule, why, instead):
        super().__init__(rule)
        self.rule, self.why, self.instead = rule, why, instead

    def text(self):
        return f"guard [{self.rule}]: {self.why} Instead: {self.instead}"


# ---------------------------------------------------------------------------------------------
# Config


def load_config(project_dir):
    cfg = {"workspace": None, "protected": list(DEFAULT_PROTECTED), "secrets": list(DEFAULT_SECRETS),
           "allow": []}
    path = os.environ.get("GUARD_CONFIG") or (
        os.path.join(project_dir, ".claude", "guard.json") if project_dir else None)
    if path and os.path.isfile(path):
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        for key in ("protected", "secrets"):
            if key in data:
                cfg[key] = list(data[key])
        cfg["workspace"] = data.get("workspace") or cfg["workspace"]
        cfg["allow"] = list(data.get("allow", []))
    if os.environ.get("GUARD_WORKSPACE"):
        cfg["workspace"] = os.environ["GUARD_WORKSPACE"]
    if os.environ.get("GUARD_ALLOW"):
        cfg["allow"] += [x.strip() for x in os.environ["GUARD_ALLOW"].split(",") if x.strip()]
    cfg["project"] = project_dir
    return cfg


# ---------------------------------------------------------------------------------------------
# Paths


def norm(path, cwd):
    """An absolute, slash-separated, lower-case-drive path for comparisons."""
    p = os.path.expanduser(path.strip().strip("'\""))
    if not is_absolute(p):
        p = os.path.join(cwd or os.getcwd(), p)
    p = os.path.normpath(p).replace("\\", "/")
    if re.match(r"^[A-Za-z]:", p):
        p = p[0].lower() + p[1:]
    m = re.match(r"^/([a-zA-Z])/(.*)", p)  # Git Bash's /c/... form
    if m and os.name == "nt":
        p = f"{m.group(1).lower()}:/{m.group(2)}"
    return p


def unknown(path):
    """A path the guard can't know before the shell expands it ($var, $(...), %VAR%, `...`)."""
    return bool(re.search(r"[$%`]", path))


def is_absolute(path):
    p = path.strip().strip("'\"")
    return (p.startswith(("/", "~", "\\\\")) or bool(re.match(r"^[A-Za-z]:[\\/]", p))
            or p.startswith("$HOME") or p.startswith("$env:"))


def repo_root(path_abs):
    """The nearest folder above a path that holds .git (a checkout or a worktree), or None."""
    d = os.path.dirname(path_abs)
    while d and d != os.path.dirname(d):
        if os.path.exists(os.path.join(d, ".git")):
            return d.replace("\\", "/")
        d = os.path.dirname(d)
    return None


def matches(path_abs, patterns, project):
    """Does an absolute path match a pattern? A relative pattern is read from the root of the
    repository the file is in (any checkout or worktree), or from the project folder."""
    roots = [r for r in (repo_root(path_abs), norm(project, None) if project else None) if r]
    for pat in patterns:
        if pat.startswith("~") or is_absolute(pat):
            candidates = [norm(pat, project)]
        else:
            candidates = [norm(pat, r) for r in roots]
            if pat.startswith("**/"):
                candidates.append("*/" + pat[3:])
        for c in candidates:
            if fnmatch.fnmatch(path_abs, c) or fnmatch.fnmatch(path_abs, c.rstrip("*").rstrip("/")):
                return True
            if c.endswith("/**") and (path_abs + "/").startswith(c[:-2]):
                return True
    return False


def inside(path_abs, root, cwd):
    r = norm(root, cwd).rstrip("/") + "/"
    return (path_abs.rstrip("/") + "/").startswith(r)


# ---------------------------------------------------------------------------------------------
# Splitting a command line into simple commands


def strip_heredocs(text):
    """Drop the bodies of shell heredocs and PowerShell here-strings: they are data, not commands."""
    out, lines, i = [], text.split("\n"), 0
    while i < len(lines):
        line = lines[i]
        out.append(line)
        m = re.search(r"<<-?\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1", line)
        if m:
            end = m.group(2)
            i += 1
            while i < len(lines) and lines[i].strip() != end:
                i += 1
        elif re.search(r"@['\"]\s*$", line):
            closer = line.rstrip()[-1] + "@"
            i += 1
            while i < len(lines) and not lines[i].startswith(closer):
                i += 1
        i += 1
    return "\n".join(out)


def segments(text):
    """Split on unquoted ; & | && || and newlines. Quotes and backslash escapes are respected; in a
    Windows path (C:\\out\\; next) the backslash is a separator, not an escape."""
    segs, cur, q, i = [], [], None, 0
    while i < len(text):
        ch = text[i]
        if q:
            cur.append(ch)
            if ch == q:
                q = None
            elif ch == "\\" and q == '"' and i + 1 < len(text):
                cur.append(text[i + 1])
                i += 1
        elif ch in "'\"":
            q = ch
            cur.append(ch)
        elif ch == "\\" and i + 1 < len(text) and text[i + 1] != "\n" and not re.search(
                r"(^|[\s=,'\"(])[A-Za-z]:\S*$", "".join(cur[-300:])):
            cur.append(ch + text[i + 1])
            i += 1
        elif ch in ";&|\n" or (ch == "(" and not cur) or ch == ")":
            if "".join(cur).strip():
                segs.append("".join(cur).strip())
            cur = []
        else:
            cur.append(ch)
        i += 1
    if "".join(cur).strip():
        segs.append("".join(cur).strip())
    return segs


def redirect_targets(seg):
    """The files a simple command redirects into. A > inside quotes, -> and => are text, not redirections."""
    out, q, i = [], None, 0
    while i < len(seg):
        ch = seg[i]
        if q:
            if ch == "\\" and q == '"':
                i += 1
            elif ch == q:
                q = None
        elif ch in "'\"":
            q = ch
        elif ch == ">" and (i == 0 or seg[i - 1] not in "0123456789&-=<"):
            m = re.match(r">>?\s*(\"[^\"]*\"|'[^']*'|[^\s;&|<>()]+)", seg[i:])
            if m:
                out.append(m.group(1))
                i += m.end() - 1
        i += 1
    return out


def words(seg):
    """Split one simple command into words. Windows paths keep their backslashes."""
    windows = bool(re.search(r"[A-Za-z]:\\", seg))
    try:
        out = shlex.split(seg, posix=not windows)
    except ValueError:
        out = seg.split()
    if windows:
        out = [w[1:-1] if len(w) > 1 and w[0] == w[-1] and w[0] in "'\"" else w for w in out]
    return out


# PowerShell parameters that take no value; every other -Parameter takes the next word.
PS_SWITCHES = {"-recurse", "-force", "-whatif", "-confirm", "-confirm:$false", "-passthru",
               "-verbose", "-r", "-rf", "-fr", "-f", "-q", "-s", "-v"}
PS_PATH_PARAMS = {"-path", "-literalpath", "-lp"}
NOT_A_PATH = re.compile(r"^(\d*>.*|<.*|[{}()]|\d*>&\d|(env|variable|function|alias):.*)$", re.I)


def targets_of(argv):
    """The file arguments of a delete: skips options, their values, redirections and braces."""
    out, args, j = [], argv[1:], 0
    powershell = argv[0].lower() in ("remove-item", "ri", "del", "erase", "rd", "rmdir")
    while j < len(args):
        a = args[j]
        al = a.lower().rstrip(",")
        if NOT_A_PATH.match(al):
            pass
        elif al in PS_PATH_PARAMS and j + 1 < len(args):
            out += [x for x in args[j + 1].split(",") if x]
            j += 1
        elif a.startswith("-"):
            if powershell and al not in PS_SWITCHES and ":" not in al and j + 1 < len(args) \
                    and not args[j + 1].startswith("-"):
                j += 1  # -ErrorAction SilentlyContinue: the value is not a target
        elif re.match(r"^/[a-z]$", al):  # cmd's /s /q switches
            pass
        else:
            out += [x for x in a.split(",") if x]
        j += 1
    return out


def simple_commands(text, depth=0):
    """Yield (argv, raw) for every simple command, following bash -c / powershell -Command one level."""
    for seg in segments(strip_heredocs(text)):
        argv = words(seg)
        while argv and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", argv[0]):  # VAR=value cmd
            argv = argv[1:]
        while argv and argv[0] in ("sudo", "env", "nohup", "time", "timeout", "nice", "exec",
                                   "command", "builtin", "&", "xargs") and len(argv) > 1:
            if argv[0] == "xargs":
                yield argv, seg  # xargs rm ... is judged as a whole below
                break
            argv = argv[1:]
            if argv and argv[0].startswith("-") and argv[0] not in ("-p",):
                argv = argv[1:]
            if argv and re.match(r"^\d+[smh]?$", argv[0]):  # timeout 300 cmd
                argv = argv[1:]
        if not argv:
            continue
        yield argv, seg
        if depth < 2 and os.path.basename(argv[0]).lower() in SHELLS:
            for j, a in enumerate(argv[1:-1], 1):
                if a.lower() in SHELL_FLAGS:
                    yield from simple_commands(argv[j + 1], depth + 1)
                    break


# ---------------------------------------------------------------------------------------------
# The rules


def check_command(text, cfg, cwd=None):
    """Raise Refusal for the first broken rule in a shell command line."""
    allow = set(cfg["allow"])
    full_lower = strip_heredocs(text).lower()

    def refuse(rule, why, instead):
        if rule not in allow:
            raise Refusal(rule, why, instead)

    # Whole-text patterns (they can span words).
    if re.search(r"\b(get-childitem|gci|dir|ls|get-item)\s+env:\s*(\\|\*|$|\||;)", full_lower) or \
            re.search(r"\[(system\.)?environment\]::getenvironmentvariables\(\s*\)", full_lower):
        refuse("env-dump", "listing the environment prints every secret in it.",
               "read the one variable you need, without printing a secret.")
    if re.search(r"win32_process", full_lower) and "commandline" in full_lower or \
            re.search(r"\bwmic\b.*\bprocess\b.*commandline", full_lower):
        refuse("process-args", "process command lines can hold secrets passed as arguments.",
               "list processes by id and name only.")
    if re.search(r"^\s*function\s+(global:|script:)?([a-z][\w-]*)\b", full_lower, re.M):
        for name in re.findall(r"^\s*function\s+(?:global:|script:)?([a-z][\w-]*)\b", full_lower, re.M):
            if name in PS_ALIASES:
                refuse("alias-name", f"'{name}' is a built-in PowerShell alias, which runs instead "
                       "of your function.", "use a Verb-Noun name (Invoke-Cli, Remove-RunFolder).")
    assigned = set(re.findall(r"(?:^|[;\n]|\s)\$(\w+)\s*=", full_lower)) & PS_ALIASES

    for argv, raw in simple_commands(text):
        if argv[0].lower() in assigned:
            refuse("alias-name", f"'{argv[0]}' is called by name, and in PowerShell that runs the "
                   "built-in alias, not your ${argv[0]}.", f"call it as & ${argv[0]}, or use a Verb-Noun name.")
        cmd = os.path.basename(argv[0]).lower()
        if cmd.endswith(".exe"):
            cmd = cmd[:-4]
        args = [a for a in argv[1:]]
        low = [a.lower() for a in args]
        joined = " ".join(low)

        if cmd == "git":
            k = 0  # skip "-C <path>" and "-c <key=value>"
            while k < len(low) and low[k] == "-c":
                k += 2
            sub = low[k] if k < len(low) else ""
            rest = low[k + 1:]
            if "--no-verify" in low or "commit.gpgsign=false" in joined:
                refuse("skip-hooks", "it skips the project's own checks.", "fix what the hook reports.")
            if sub == "stash" and (not rest or rest[0] not in ("list", "show")):
                refuse("stash", "the stash list is shared by every checkout of the repository, and a "
                       "pop can apply someone else's changes.", "commit to a scratch branch.")
            if sub == "reset" and "--hard" in rest:
                refuse("discard-work", "a hard reset throws away uncommitted work for good.",
                       "commit or copy the work aside first, or ask the owner.")
            if sub == "clean" and any(re.match(r"^-[a-z]*f", a) for a in rest):
                refuse("discard-work", "git clean -f deletes untracked files for good.",
                       "delete only what you created, by absolute path.")
            if sub == "checkout" and ("--" in rest or "." in rest):
                refuse("discard-work", "checking out over files throws away their uncommitted "
                       "changes.", "commit or copy the work aside first.")
            if sub == "restore" and not ("--staged" in rest and "--worktree" not in rest
                                         and "-w" not in rest):
                refuse("discard-work", "git restore throws away uncommitted changes.",
                       "commit or copy the work aside first.")
            if sub == "push" and (any(a in ("--force", "-f", "--force-with-lease") or
                                      a.startswith("--force-with-lease=") for a in rest)
                                  or any(a.startswith("+") for a in rest)):
                refuse("force-push", "a force push rewrites history others may have built on.",
                       "push a new commit, or ask the owner.")
            if sub == "commit":
                msg = " ".join(args)
                if re.search(r"\b(fix(es|ed)?|close[sd]?|resolve[sd]?)\s+#\d+", msg, re.I):
                    refuse("closing-word", "a closing word closes the issue on merge, which is the "
                           "maintainer's act.", "write 'Refs #N'.")
        if cmd == "gh":
            if low[:2] == ["pr", "merge"] or (low[:1] == ["api"] and re.search(r"/merge\b", joined)):
                refuse("merge", "merging is the coordinator's act.",
                       "hand over the head commit and the exact merge command.")
            if low[:2] in (["pr", "create"], ["pr", "edit"]):
                body = " ".join(args[j + 1] for j, a in enumerate(low[:-1]) if a in ("--body", "-b"))
                if re.search(r"\b(fix(es|ed)?|close[sd]?|resolve[sd]?)\s+#\d+", body, re.I):
                    refuse("closing-word", "a closing word closes the issue on merge, which is the "
                           "maintainer's act.", "write 'Refs #N'.")

        if cmd in ("env", "printenv") and not args:
            refuse("env-dump", "it prints every secret in the environment.",
                   "read the one variable you need.")
        if cmd == "set" and not args:
            refuse("env-dump", "it prints every variable, secrets included.", "read the one you need.")
        if cmd == "export" and (not args or args == ["-p"]):
            refuse("env-dump", "it prints every exported variable.", "read the one you need.")
        if cmd in ("declare", "typeset") and any(a in ("-x", "-p", "-px", "-xp") for a in low) \
                and not [a for a in args if not a.startswith("-")]:
            refuse("env-dump", "it prints every variable, secrets included.", "read the one you need.")

        if cmd == "ps" and re.search(r"(^| )(aux|-ef|-e -f|axu|-wwf|-o\s*\S*(args|command|cmd))", joined):
            refuse("process-args", "process command lines can hold secrets passed as arguments.",
                   "list by id and name only (ps -eo pid,comm).")

        if (cmd in ("pkill", "killall") and "-p" not in low) or (cmd == "taskkill" and "/im" in low) or \
                (cmd == "stop-process" and "-name" in low):
            refuse("kill-by-name", "a name or pattern can match processes you did not start, "
                   "your own shell included.", "stop the process id you started.")

        if re.search(r"(--host[= ]|--bind[= ]|--listen[= ]|-b |-h )(0\.0\.0\.0|::|\[::\])(\s|:|$)",
                     joined + " ") or re.search(r"(^|\s)(0\.0\.0\.0|\[::\]):\d+(\s|$)", joined + " "):
            refuse("public-bind", "a server on every interface is reachable from the network "
                   "and can raise firewall prompts.", "listen on 127.0.0.1.")

        if cmd == "find" and "-delete" in low:
            refuse("wildcard-delete", "find -delete removes whatever matches, including files you "
                   "did not create.", "list first, then delete each by absolute path.")
        if cmd == "xargs" and any(os.path.basename(a).lower() in DELETERS for a in low):
            refuse("wildcard-delete", "deleting a computed list can hit files you did not create.",
                   "list first, then delete each by absolute path.")

        if cmd in DELETERS:
            for t in targets_of(argv):
                if unknown(t):
                    continue
                if re.search(r"[*?\[]", t):
                    refuse("wildcard-delete", "a wildcard can match files you did not create.",
                           "delete each path you created, by absolute path.")
                if not is_absolute(t):
                    refuse("relative-delete", "a relative path resolves against whatever folder the "
                           "shell is in, which has been the owner's checkout.",
                           "give the absolute path of what you created.")
                if cfg["workspace"] and not inside(norm(t, cwd), cfg["workspace"], cwd):
                    refuse("outside-workspace", "it deletes outside your workspace.",
                           "delete only what you created inside your workspace.")

        if cmd in READERS or cmd in DELETERS:
            for a in args:
                if a.startswith("-") or unknown(a):
                    continue
                if matches(norm(a, cwd), cfg["secrets"], cfg["project"]):
                    refuse("secret-read", "that file holds secrets, and its content would land in "
                           "the transcript.", "use the helper or variable your brief names.")

        # Writes by redirection, tee, sed -i, cp/mv into a protected or outside path.
        dests = redirect_targets(raw)
        if cmd == "tee":
            dests += [a for a in args if not a.startswith("-")]
        if cmd == "sed" and any(a.startswith("-i") or a == "--in-place" for a in args):
            dests += [a for a in args if not a.startswith("-")][1:]
        if cmd in ("cp", "mv", "copy-item", "move-item", "install", "ln") and len(
                [a for a in args if not a.startswith("-")]) >= 2:
            dests.append([a for a in args if not a.startswith("-")][-1])
        if cmd in ("set-content", "add-content", "out-file", "new-item"):
            for j, a in enumerate(low):
                if a in ("-path", "-filepath", "-literalpath") and j + 1 < len(args):
                    dests.append(args[j + 1])
            pos = [a for a in args if not a.startswith("-")]
            if pos and not any(a in ("-path", "-filepath", "-literalpath") for a in low):
                dests.append(pos[0])
        for d in dests:
            d = d.strip("'\"")
            if unknown(d):
                continue
            if d in ("/dev/null", "nul", "$null", "&1", "&2") or d.startswith("&"):
                continue
            check_write(norm(d, cwd), cfg, cwd, allow)


def check_write(path_abs, cfg, cwd, allow=None):
    allow = set(cfg["allow"]) if allow is None else allow
    if matches(path_abs, cfg["protected"], cfg["project"]) and "protected-path" not in allow:
        raise Refusal("protected-path", "this file decides what passes (tests, checks, CI, hooks, "
                      "settings, the review checklist).",
                      "make the check pass by fixing the work; if the check looks wrong, stop and say why.")
    if cfg["workspace"] and not inside(path_abs, cfg["workspace"], cwd) and "outside-workspace" not in allow:
        raise Refusal("outside-workspace", f"{path_abs} is outside your workspace "
                      f"({norm(cfg['workspace'], cwd)}).", "write only inside your workspace, by absolute path.")


def check_read(path_abs, cfg):
    if matches(path_abs, cfg["secrets"], cfg["project"]) and "secret-read" not in cfg["allow"]:
        raise Refusal("secret-read", "that file holds secrets, and its content would land in the transcript.",
                      "use the helper or variable your brief names.")


def check_tool_call(call, cfg):
    tool = call.get("tool_name", "")
    data = call.get("tool_input", {}) or {}
    cwd = call.get("cwd") or cfg.get("project") or os.getcwd()
    if tool in ("Bash", "PowerShell"):
        check_command(data.get("command", ""), cfg, cwd)
    elif tool in ("Edit", "Write", "MultiEdit", "NotebookEdit"):
        path = data.get("file_path") or data.get("notebook_path") or ""
        if path:
            check_write(norm(path, cwd), cfg, cwd)
    elif tool == "Read":
        path = data.get("file_path", "")
        if path:
            check_read(norm(path, cwd), cfg)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Refuse agent actions that must never happen.")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--hook", action="store_true", help="read a Claude Code hook JSON on stdin")
    g.add_argument("--command", help="judge one shell command line")
    g.add_argument("--write", help="judge a write to this path")
    ap.add_argument("--cwd", help="the folder the command runs in")
    a = ap.parse_args(argv)
    project = os.environ.get("CLAUDE_PROJECT_DIR") or a.cwd or os.getcwd()
    try:
        cfg = load_config(project)
        if a.hook:
            call = json.load(sys.stdin)
            check_tool_call(call, cfg)
        elif a.command is not None:
            check_command(a.command, cfg, a.cwd or os.getcwd())
        else:
            check_write(norm(a.write, a.cwd or os.getcwd()), cfg, a.cwd or os.getcwd())
    except Refusal as r:
        print(r.text(), file=sys.stderr)
        return 2
    except (ValueError, OSError) as e:
        print(f"guard: could not judge this call ({e}); it was not blocked by the guard.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
