"""What a replay cell reads of a frozen task: its two halves (`freeze.halves`),
and what the environment agent and the MCP stub are given of its host half.
Enterprise's `eval/taskreplay/replay/task.py`, ported; there is no
development path from a draft (`from_draft`), since a cell here only ever
replays a frozen task.

`sandbox` is what the candidate may see; `host` never reaches the sandbox's
main container. Large values in either are blobs, read through `read`
(the blob store's `get`).
"""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass

from .. import reach

Read = Callable[[str], bytes | None]


@dataclass
class ReplayTask:
    id: str
    sandbox: dict  # the candidate's: snapshot, first message, history, start folder, checkouts
    host: dict  # never in main: replay script, the session through the task, recordings, reference

    @property
    def script(self) -> list[dict]:
        """The user's later messages: {request_id, user, replying_to, answers}."""
        return self.host.get("replay") or []

    @property
    def home(self) -> str | None:
        """The checkout the task works in (`checkout_holding`)."""
        return checkout_holding(
            self.sandbox.get("cwd"), [c["path"] for c in self.sandbox.get("checkouts") or [] if c.get("path")]
        )

    @property
    def other_repos(self) -> list[str]:
        """The checkouts of repos other than its home's: the other repos its session used (AL-223), whose work is
        the candidate's too."""
        checkouts = self.sandbox.get("checkouts") or []
        mine = next((c.get("repo") for c in checkouts if c.get("path") == self.home), None)
        return [c["path"] for c in checkouts if c.get("path") and c.get("repo") and c["repo"] != mine]


def checkout_holding(cwd: str | None, checkouts: list[str]) -> str | None:
    """The checkout a task works in: the one its start folder is in, which is the one the driver tagged `start` on
    last (`driver.mark_start`); else the session's own, which freeze lists first. The mining verifier runs a task's
    test commands where this says, as replay does."""
    at = (cwd or "").rstrip("/")
    holding = [p for p in checkouts if at == p.rstrip("/") or at.startswith(p.rstrip("/") + "/")]
    return max(holding, key=len) if holding else (checkouts[0] if checkouts else None)


def load(conn, org_id: str, task_id: str) -> ReplayTask:
    row = conn.execute("select sandbox, host from tr_tasks where org_id = %s and id = %s", (org_id, task_id)).fetchone()
    if not row:
        raise LookupError(f"no frozen task {task_id}")
    return ReplayTask(task_id, row[0], row[1])


def text(read: Read, sha: str | None) -> str:
    data = read(sha) if sha else None
    return data.decode("utf-8", "replace") if isinstance(data, bytes) else data or ""


def recordings(read: Read, task: ReplayTask) -> list[dict]:
    """The recorded outside calls as the environment agent reads them: what was called
    (a shell command, or a tool and its input) and everything it returned."""
    out = []
    for c in task.host.get("captured_calls") or []:
        if not c.get("found") or str(c.get("detail") or "").startswith("git ") or c.get("write") or c.get("withheld"):
            # never played back: remote git (it fails on its own in the sandbox), writes (refused; their inputs can
            # carry the original's work), and reads outside their system's window (draft.captured)
            continue
        raw = c.get("input") if c.get("input") is not None else text(read, c.get("input_blob"))
        try:
            args = json.loads(raw)
        except (TypeError, ValueError):
            args = raw
        shell = isinstance(args, dict) and isinstance(args.get("command") or args.get("cmd"), (str, list))
        command = args.get("command") or args.get("cmd") if shell else None
        out.append(
            {
                "turn": c.get("turn"),
                "kind": c["kind"],
                "tool": c.get("detail"),
                "write": c.get("write"),
                "error": c.get("error"),
                "shell": shell,
                "input": " ".join(command) if isinstance(command, list) else command if shell else raw,
                "scripts": {p: text(read, sha) for p, sha in (c.get("scripts") or {}).items()},
                "output": text(read, c.get("output_blob")),
            }
        )
    return out


def mcp_tools(task: ReplayTask) -> dict[str, list[str]]:
    """{server: [tool, …]} the session called through MCP: the stub offers these by name."""
    out: dict[str, list[str]] = {}
    for c in task.host.get("captured_calls") or []:
        if c["kind"].startswith("mcp:") and c.get("detail"):
            tools = out.setdefault(c["kind"][4:], [])
            if c["detail"] not in tools:
                tools.append(c["detail"])
    return out


def learned(task: ReplayTask) -> dict[str, str]:
    """{program: kind} of the outside programs the session ran that the rules' seed list lacks: the ones
    classify-calls named for the organization (AL-236), as the kind of the calls that ran them. The environment
    agent knows them beside its rules, so a candidate's call of one is matched to the recordings."""
    out: dict[str, str] = {}
    for c in task.host.get("captured_calls") or []:
        for p in c.get("programs") or []:
            if p not in reach.NETWORK_BINARIES:
                out.setdefault(p, c["kind"])
    return out


def programs(task: ReplayTask) -> list[str]:
    """The outside programs the session's calls ran (kubectl, psql, …), writes and withheld reads too: each gets a
    stand-in on the candidate's PATH (`cli_stub.py`)."""
    return sorted({p for c in task.host.get("captured_calls") or [] for p in c.get("programs") or []})
