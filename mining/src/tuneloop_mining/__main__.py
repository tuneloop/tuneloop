"""`python -m tuneloop_mining snapshot [--once] [--parallel N]`, and
`python -m tuneloop_mining busy`: whether any step's claim is held, which
deploy.sh asks before it restarts the service.

Reads its settings from the environment, as the router does: `DATABASE_URL`,
`TUNELOOP_CONFIG_KEY` (to open an organization's Modal token and Mining key),
`TUNELOOP_GATEWAY_URL` (where the mining model is asked; unset, nothing is
drafted, verified or fixed), `ROUTER_MIRROR_DIR`, `ROUTER_BIN`, `SANDBOX_BASE_IMAGE`, the blob
store's (`blobs.py`) and each provider's (`sandbox/__init__.py`).
"""

from __future__ import annotations

import argparse
import os
import sys

from . import blobs, db, worker
from .sealed import ConfigKey

# `busy`'s exit status while claims are held, apart from 1 and 2 (an error, a
# bad argument): deploy.sh leaves the service on its image rather than strand them.
BUSY = 3


def busy(conn) -> tuple[int, str]:
    """The exit status and a line: what is held, or idle."""
    held = db.in_flight(conn)
    if not held:
        return 0, "idle"
    return BUSY, ("in flight: " + ", ".join(f"{n} {step}" for step, n in held.items())
                  + " (a restart strands each until its lease lapses)")


def main() -> None:
    parser = argparse.ArgumentParser(prog="tuneloop_mining")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("snapshot", help="snapshot, draft, verify, fix and freeze the tasks of ready datasets, and keep "
                                        "doing it")
    p.add_argument("--once", action="store_true", help="snapshot what is waiting, then exit")
    p.add_argument("--parallel", type=int, default=2, help="tasks at once in this process")
    p.add_argument("--interval", type=float, default=30.0, help="seconds between looks when there is nothing to do")
    sub.add_parser("busy", help=f"say what is in flight; exit {BUSY} while anything is, 0 when idle")
    args = parser.parse_args()
    if args.cmd == "busy":
        code, line = busy(db.connect(os.environ["DATABASE_URL"]))
        print(line, flush=True)
        sys.exit(code)
    key = ConfigKey.from_env() if os.environ.get("TUNELOOP_CONFIG_KEY") else None
    worker.run(worker.Settings.from_env(), blobs.from_env(), key, once=args.once, parallel=args.parallel,
               interval=args.interval)


if __name__ == "__main__":
    main()
