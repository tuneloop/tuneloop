"""`python -m tuneloop_mining snapshot [--once] [--parallel N]`.

Reads its settings from the environment, as the router does: `DATABASE_URL`,
`TUNELOOP_CONFIG_KEY` (to open an organization's Modal token and Mining key),
`TUNELOOP_GATEWAY_URL` (where the mining model is asked; unset, nothing is
drafted, verified or fixed), `ROUTER_MIRROR_DIR`, `ROUTER_BIN`, `SANDBOX_BASE_IMAGE` (unset: ours, public), the blob
store's (`blobs.py`) and each provider's (`sandbox/__init__.py`).
"""

from __future__ import annotations

import argparse
import os

from . import blobs, worker
from .sealed import ConfigKey


def main() -> None:
    parser = argparse.ArgumentParser(prog="tuneloop_mining")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("snapshot", help="snapshot, draft, verify, fix and freeze the tasks of ready datasets, and keep "
                                        "doing it")
    p.add_argument("--once", action="store_true", help="snapshot what is waiting, then exit")
    p.add_argument("--parallel", type=int, default=2, help="tasks at once in this process")
    p.add_argument("--interval", type=float, default=30.0, help="seconds between looks when there is nothing to do")
    args = parser.parse_args()
    key = ConfigKey.from_env() if os.environ.get("TUNELOOP_CONFIG_KEY") else None
    worker.run(worker.Settings.from_env(), blobs.from_env(), key, once=args.once, parallel=args.parallel,
               interval=args.interval)


if __name__ == "__main__":
    main()
