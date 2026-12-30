#!/usr/bin/env python3
"""on_stop: run the project's checks when an agent tries to finish, and send it back if they fail.

What it does
  Runs one check command (the project's check script). If it passes, the agent may stop. If it
  fails, the agent is sent back with the end of the output, to fix the work. After three failed
  tries in a row it lets the agent stop and says the checks still fail, so a check that can never
  pass doesn't keep a session busy all night. The merge still waits for CI.

  It runs only where it is safe to run the project's code from a hook (hooks run outside any
  sandbox): in a cloud or VM session (CLAUDE_CODE_REMOTE=true), or where GUARD_STOP=1 says so.
  Anywhere else it allows the stop and does nothing.

Why exit 2
  In Claude Code a Stop hook that exits 2 sends the agent back with stderr; exit 1 means "the hook
  broke" and the agent just stops. A failing test usually exits 1, so the result is translated here.

Config
  GUARD_CHECK   the check command (default: "bash scripts/check.sh")
  GUARD_TRIES   tries before giving up (default 3)
  GUARD_STOP_TIMEOUT  seconds the check may take (default 540; the hook is cancelled at 600)

Usage (Claude Code settings, Stop hook):  python3 .claude/hooks/on_stop.py
Exit codes: 0 stop allowed, 2 sent back (reason on stderr).
"""
import hashlib
import json
import os
import shlex
import subprocess
import sys
import tempfile


def split_command(command):
    """The check command as an argument list, so no shell runs it. Windows paths keep their backslashes."""
    if os.name == "nt":
        return [w[1:-1] if len(w) > 1 and w[0] == w[-1] and w[0] in "'\"" else w
                for w in shlex.split(command, posix=False)]
    return shlex.split(command)


def tries_file(session):
    key = hashlib.sha256((session or "no-session").encode()).hexdigest()[:16]
    return os.path.join(tempfile.gettempdir(), f"on-stop-tries-{key}")


def main():
    try:
        call = json.load(sys.stdin)
    except ValueError:
        call = {}
    if os.environ.get("CLAUDE_CODE_REMOTE") != "true" and os.environ.get("GUARD_STOP") != "1":
        return 0
    project = os.environ.get("CLAUDE_PROJECT_DIR") or os.getcwd()
    command = os.environ.get("GUARD_CHECK", "bash scripts/check.sh")
    limit = int(os.environ.get("GUARD_TRIES", "3"))
    timeout = int(os.environ.get("GUARD_STOP_TIMEOUT", "540"))
    counter = tries_file(call.get("session_id"))

    try:
        run = subprocess.run(split_command(command), cwd=project, stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout)
        output, passed = run.stdout.decode("utf-8", "replace"), run.returncode == 0
    except subprocess.TimeoutExpired:
        output, passed = f"the check took longer than {timeout} s and was stopped", False
    except OSError as e:
        output, passed = f"the check could not start ({e}); is GUARD_CHECK right?", False

    if passed:
        if os.path.exists(counter):
            os.remove(counter)
        return 0

    with open(counter, "a", encoding="utf-8") as fh:
        fh.write("try\n")
    with open(counter, encoding="utf-8") as fh:
        tries = len(fh.readlines())
    if tries > limit:
        os.remove(counter)
        print(json.dumps({"systemMessage": f"The checks still fail after {limit} tries; the agent "
                          "stopped anyway. Run them again before any merge."}))
        return 0

    tail = output[-8000:].splitlines()[-80:]
    print(f"The checks failed ({command}), try {tries} of {limit}:", file=sys.stderr)
    print("\n".join(tail), file=sys.stderr)
    print("Fix the work, not the check. If a check is wrong or you can't reach something, "
          "stop and say what's blocking you.", file=sys.stderr)
    print("Checks failed")  # stdout must not be empty, or a missing-file message reads as a broken hook
    return 2


if __name__ == "__main__":
    sys.exit(main())
