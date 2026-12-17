"""`python -m tuneloop_mining snapshot [--once] [--parallel N]`: pick, prep and
title the sessions of studies (docs/internal/studies.md); `replay [--once] [--parallel N]`:
run studies' session runs and judge them; `busy [--replay]`: whether any of the
worker's claims is held (with `--replay`, any run, comparison or harness image build),
which deploy.sh asks before it restarts the service; and `mirror --org ORG
[--commit REV]`: one organization's repo mirrors brought up to date by hand, and
what each holds.

Reads its settings from the environment, as the router does: `DATABASE_URL`,
`TUNELOOP_CONFIG_KEY` (to open an organization's Modal token, Mining key and
GitHub App key), `TUNELOOP_GATEWAY_URL` (where the mining model is asked;
unset, no session is prepped, titled or run), `ROUTER_MIRROR_DIR`,
`ROUTER_BIN` (`router labels`), `SANDBOX_BASE_IMAGE` (unset: ours, public),
the blob store's (`blobs.py`) and each provider's (`sandbox/__init__.py`).
"""

from __future__ import annotations

import argparse
import os
import sys

from . import blobs, db, github, worker
from .mirror import Mirrors
from .sealed import ConfigKey

# `busy`'s exit status while claims are held, apart from 1 and 2 (an error, a
# bad argument): deploy.sh leaves the service on its image rather than strand them.
BUSY = 3


def busy(conn, replay: bool = False) -> tuple[int, str]:
    """The exit status and a line: what is held, or idle. Mining's claims, or with `replay` the replay worker's: each
    Deployment is asked about its own."""
    if replay:
        from .replay import db as replay_db

        held = replay_db.in_flight(conn)
    else:
        held = db.in_flight(conn)
    if not held:
        return 0, "idle"
    return BUSY, (
        "in flight: "
        + ", ".join(f"{n} {step}" for step, n in held.items())
        + " (a restart strands each until its lease lapses)"
    )


def mirror(
    settings: worker.Settings, key: ConfigKey | None, org: str, commit: str | None, http: github.Http = github.send
) -> list[str]:
    """Sync one organization's mirrors now, and say what each holds: lines to print."""
    with db.connect(settings.database_url) as conn:
        app = github.app_for(conn, key, org, http=http)
    token = app.token()
    repos = app.repos(token)
    mirrors = Mirrors(settings.mirror_dir, org, token.token)
    lines = [f"{org}: the GitHub App reaches {len(repos)} repo(s)"]
    for repo, error in mirrors.sync(repos, pulls=lambda name, since: app.pulls(token, name, since)):
        if error is not None:
            lines.append(f"  {repo.full_name}  {error}")
            continue
        m = mirrors.named(repo.full_name)
        branch = m.default_branch() or repo.default_branch
        recovered = len(m.recovered())
        lines.append(
            f"  {repo.full_name}  {branch} at {m.full_sha(branch) or '(empty)'}  {m.path}"
            f"  {recovered} deleted branch(es) recovered from pull requests"
        )
    if commit:
        held = mirrors.holding(commit)
        lines.append(f"{commit} is {held[1]}, in {held[0].name}" if held else f"{commit}: no mirrored repo holds it")
    return lines


def main() -> None:
    parser = argparse.ArgumentParser(prog="tuneloop_mining")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("snapshot", help="pick, prep and title the sessions of studies, and keep doing it")
    p.add_argument("--once", action="store_true", help="do what is waiting, then exit")
    p.add_argument("--parallel", type=int, default=2, help="claims at once in this process")
    p.add_argument("--interval", type=float, default=30.0, help="seconds between looks when there is nothing to do")
    r = sub.add_parser("replay", help="run the session runs of studies and judge them, and keep doing it")
    r.add_argument("--once", action="store_true", help="run what is waiting, then exit")
    r.add_argument("--parallel", type=int, default=2, help="runs at once in this process")
    r.add_argument("--interval", type=float, default=30.0, help="seconds between looks when there is nothing to do")
    b = sub.add_parser("busy", help=f"say what is in flight; exit {BUSY} while anything is, 0 when idle")
    b.add_argument("--replay", action="store_true", help="the replay worker's runs, comparisons and layers")
    m = sub.add_parser("mirror", help="bring one organization's repo mirrors up to date now, and say what each holds")
    m.add_argument("--org", required=True, help="the organization whose GitHub App to use")
    m.add_argument("--commit", help="also say which repo holds this commit: a full hash, a short one, or a ref")
    args = parser.parse_args()
    if args.cmd == "busy":
        code, line = busy(db.connect(os.environ["DATABASE_URL"]), replay=args.replay)
        print(line, flush=True)
        sys.exit(code)
    key = ConfigKey.from_env() if os.environ.get("TUNELOOP_CONFIG_KEY") else None
    if args.cmd == "mirror":
        print("\n".join(mirror(worker.Settings.from_env(), key, args.org, args.commit)), flush=True)
        return
    if args.cmd == "replay":
        from .replay import loop

        loop.run(
            worker.Settings.from_env(),
            blobs.from_env(),
            key,
            once=args.once,
            parallel=args.parallel,
            interval=args.interval,
        )
        return
    worker.run(
        worker.Settings.from_env(),
        blobs.from_env(),
        key,
        once=args.once,
        parallel=args.parallel,
        interval=args.interval,
    )


if __name__ == "__main__":
    main()
