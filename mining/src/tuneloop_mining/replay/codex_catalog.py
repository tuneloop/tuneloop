"""Codex's model catalog for a replay's candidate (docs/internal/task-replay.md §5.2), written in the sandbox before each run:

    python3 codex_catalog.py <candidate.json> <models.json>

Codex knows only the models in its catalog; one it doesn't know runs on fallback metadata, without Codex's own
instructions, `apply_patch` or tool search. So the candidate's entry is a copy of Codex's own entry for a reference
model, as deploy/codex-models.py makes one for a developer, with the candidate's id and window (`candidate.json`:
{"slug", "window"}). The reference comes from the installed Codex (`codex debug models --bundled`), so it is always
that version's. The candidate is the catalog's only model, so a subagent can be put on no other.

Standard library only: it runs in the sandbox, beside hook.py.
"""

from __future__ import annotations

import copy
import json
import subprocess
import sys

REFERENCE = "gpt-5.5"


def entry(bundled: dict | list, slug: str, window: int) -> dict:
    """The reference entry with the candidate's id and window, and nothing of the reference's own offers."""
    entries = bundled["models"] if isinstance(bundled, dict) else bundled
    reference = next((m for m in entries if m.get("slug") == REFERENCE), None)
    if reference is None:
        raise SystemExit(f"codex's bundled catalog has no `{REFERENCE}` entry")
    out = copy.deepcopy(reference)
    out.update(
        slug=slug,
        display_name=slug,
        description="replay candidate",
        priority=0,
        context_window=window,
        max_context_window=window,
        additional_speed_tiers=[],
        service_tiers=[],
        upgrade=None,
    )
    return out


def main() -> None:
    spec_path, out_path = sys.argv[1:3]
    with open(spec_path) as f:
        spec = json.load(f)
    got = subprocess.run(["codex", "debug", "models", "--bundled"], capture_output=True, text=True, check=True)
    with open(out_path, "w") as f:
        json.dump({"models": [entry(json.loads(got.stdout), spec["slug"], int(spec["window"]))]}, f)


if __name__ == "__main__":
    main()
