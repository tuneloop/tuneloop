"""One cell (docs/task-replay.md §5): a frozen task run by one model in one
harness, in a sandbox started from the task's harness layer. Enterprise's
`eval/taskreplay/replay/cell.py` `run`, ported:

  setup      the organization's sandbox setup, the frozen task, its harness layer
  sandbox    started from the layer with no network; the relay held open in it
  prep       the task's test command and test baseline, made by its first cell
  files      the hook, the MCP stub and the harness's own config
  runs       up to MAX_RUNS agent runs, one per message: the first is the task's first message with the
             session before it as text above it; after each, the simulated user decides what comes next
  verifier   the patch from `start`, the repo's tests, fail-on-base
  outputs    blobs: the patch, the candidate's rebuilt session, the environment's log, each run's own output;
             the cell's row: what came of it, its costs as the gateway priced them

Every model call goes through the gateway on the organization's Mining key,
marked as a replay and tagged with the cell's part, so its costs are sums of
`requests` (§7). The candidate's calls go through the relay; the simulated
user's and the environment agent's from here.

Cells finish ungraded until the grader is built (§12, step 3).
"""

from __future__ import annotations

import gzip
import json
import re
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

import requests

from .. import db as mining_db
from ..llm import Model
from ..messages import ModelError
from ..sandbox import Limits, Provider, SandboxError
from ..session import unix
from . import db, env_agent, harness, history, layer, prep, relay, simulator, verifier
from . import task as task_mod

PREP_VERSION = 1
MAX_RUNS = 8  # agent runs per cell, one per message the simulated user sends
RUN_TIMEOUT_S = 30 * 60  # one agent run: one cut off ends its cell, graded on what it did
SANDBOX_S = 3 * 3600
COMPACT_AT = 0.8  # a text history's share of the candidate's window
CAPTURE_WAIT_S = 60  # for the gateway's capture to hold an agent run's calls
ENV_LOG_CLIP = 1500
DEFAULT_WINDOW = 200_000  # Claude Code's own for an id it doesn't know, and the gateway declares nothing
LONG_WINDOW = 1_000_000  # an id the gateway lists as `[1m]`
_HERE = Path(__file__).resolve().parent


def gateway_listing(gateway_url: str, key: str) -> dict[str, dict]:
    """The models the key's organization serves, by id, as the gateway's `GET /v1/models` lists them: a model with
    a million-token window as `<id>[1m]`, and its declared window, when it declares one, as `max_input_tokens`."""
    r = requests.get(f"{gateway_url.rstrip('/')}/v1/models", headers={"x-tuneloop-key": key}, timeout=30)
    r.raise_for_status()
    return {e["id"]: e for e in r.json().get("data") or [] if isinstance(e, dict) and isinstance(e.get("id"), str)}


def window_of(model: str, listed: dict[str, dict]) -> int | None:
    """The candidate's window in tokens, as the gateway lists it: the one it declares, else a million for an id
    listed as `[1m]`, else 200,000. None when the gateway serves no such model."""
    bare, long = listed.get(model), listed.get(f"{model}[1m]")
    if bare is None and long is None:
        return None
    declared = (bare or {}).get("max_input_tokens") or (long or {}).get("max_input_tokens")
    return int(declared) if declared else LONG_WINDOW if long is not None else DEFAULT_WINDOW


@dataclass
class Context:
    """What a cell needs from the worker: its database, blob store and settings, and how it reaches a provider,
    the relay, the gateway's rebuild of a session, its model listing, and a model."""
    conn: object
    blobs: object
    gateway_url: str
    provider_of: Callable  # (setup) -> Provider
    mining_key_of: Callable  # (setup) -> the Mining key, opened
    document_of: Callable  # (org_id, session_id) -> the session's rebuilt document, or None
    open_relay: Callable = relay.open_in
    model_of: Callable | None = None  # (gateway_url, key, model, headers) -> Model
    listing_of: Callable = gateway_listing  # (gateway_url, key) -> {id: entry}
    clock: Callable[[], float] = time.time
    sleep: Callable[[float], None] = time.sleep


@dataclass
class Candidate:
    """The candidate as its harness is given it: the id (Claude Code's carries `[1m]` when the gateway lists the
    model so; the gateway strips it again) and its window in tokens, which sizes the history."""
    model_id: str
    window: int


@dataclass
class Outcome:
    status: str  # ok | error | cancelled | waiting | lost
    stopped_reason: str | None = None
    error: str | None = None
    detail: dict = field(default_factory=dict)
    blobs: dict = field(default_factory=dict)


def stamped(message: str, when: float | None) -> str:
    """The message as sent, with the original session's time at it first. The sandbox's clock (and so the date
    in the harness's own prompt) is today's: a model that takes "today" from it misjudges anything the session
    dated relative to now (a deadline, "last week")."""
    if not when:
        return message
    return f"[Current time: {datetime.fromtimestamp(when, timezone.utc).strftime('%a %Y-%m-%d %H:%M UTC')}]\n\n{message}"


def home_of(cwd: str | None) -> str | None:
    """The developer's home folder, from where the task starts: `~` means what it meant there."""
    m = re.match(r"^(/Users/[^/]+|/home/[^/]+)(/|$)", cwd or "")
    return m.group(1) if m else None


def _times(session: dict) -> dict[str, float]:
    """When each request's user message was sent, by request id."""
    out = {}
    for e in session.get("events") or []:
        if e.get("kind") == "user" and e.get("requestId") and (ts := unix(e.get("ts"))) is not None:
            out.setdefault(e["requestId"], ts)
    return out


def _json_blob(ctx: Context, sha: str | None) -> dict | None:
    data = ctx.blobs.get(sha) if sha else None
    return json.loads(data) if data else None


def _model(ctx: Context, key: str, model: str, cell: db.Cell, part: str) -> Model:
    headers = {"x-tuneloop-synthetic": relay.SYNTHETIC, "x-tuneloop-replay-cell": f"{cell.id}/{part}"}
    make = ctx.model_of or (lambda url, k, m, h: Model(url, k, m, headers=h))
    return make(ctx.gateway_url, key, model, headers)


def run(ctx: Context, cell: db.Cell) -> Outcome:
    """The cell, end to end. Its row is the caller's to write."""
    conn = ctx.conn
    setup = mining_db.setup(conn, cell.org_id)
    if setup is None or not setup.mining_key:
        return Outcome("error", error="no sandbox setup, or no mining model chosen")
    adapter = harness.ADAPTERS.get(cell.harness)
    if adapter is None:
        return Outcome("error", error=f"the {cell.harness} harness is not built for replay yet")
    try:
        task = task_mod.load(conn, cell.org_id, cell.task_id)
    except LookupError as e:
        return Outcome("error", error=str(e))
    snapshot = task.sandbox.get("snapshot") or {}
    if snapshot.get("provider") != setup.provider:
        return Outcome("error", error=f"the task was frozen on {snapshot.get('provider')} sandboxes, and the "
                                      f"organization now runs {setup.provider}")
    key = ctx.mining_key_of(setup)
    try:
        listed = ctx.listing_of(ctx.gateway_url, key)
    except (requests.RequestException, ValueError) as e:
        return Outcome("error", error=f"the gateway's model listing: {type(e).__name__}: {e}"[:500])
    window = window_of(cell.model, listed)
    if window is None:
        return Outcome("error", error=f"the gateway does not serve {cell.model} to this organization")
    provider: Provider = ctx.provider_of(setup)
    state, ref = layer.ensure(conn, provider, cell.org_id, snapshot)
    if state == "wait":
        return Outcome("waiting", error="its harness layer is being made")
    if state != "ok":
        return Outcome("error", error=f"its harness layer could not be made: {ref}")
    sb = provider.start(ref, network=False, limits=Limits(cpu=2, memory_mb=8192, timeout_s=SANDBOX_S),
                        labels={"tuneloop.dev/org": cell.org_id, "tuneloop.dev/kind": "replay-cell"})
    out = Outcome("ok")
    candidate = Candidate(adapter.model_id(cell.model, listed), window)
    try:
        _replay(ctx, cell, task, adapter, candidate, sb, key, out)
    except (SandboxError, relay.RelayError, OSError) as e:
        out.status, out.error = "error", f"{type(e).__name__}: {e}"[:500]
    finally:
        sb.close()
    _outputs(ctx, cell, out)
    return out


def _replay(ctx: Context, cell: db.Cell, task: task_mod.ReplayTask, adapter, candidate: Candidate, sb, key: str,
            out: Outcome) -> None:
    conn, settings, model = ctx.conn, cell.settings, cell.model
    home, cwd = task.home, task.sandbox.get("cwd") or task.home or "/"
    dev_home = home_of(cwd)

    # What a task's cells share, made by its first.
    made = db.prep(conn, cell.org_id, task.id, PREP_VERSION)
    if made is None:
        test_cmd = prep.read_test_command(sb, home) if home else None
        made = (test_cmd, prep.baseline(sb, home, test_cmd) if home else None)
        db.keep_prep(conn, cell.org_id, task.id, PREP_VERSION, test_cmd=made[0], baseline=made[1])
    test_cmd, baseline = made
    out.detail["settings"] = {"harness": cell.harness, "effort": settings.get("effort"), "history_mode": "text",
                              "model_id": candidate.model_id, "window": candidate.window,
                              "support_models": {r: settings.get(r) for r in ("simulator", "environment", "grader")},
                              "baseline": baseline is not None, "test_cmd": test_cmd}
    if baseline is not None:
        out.blobs["baseline"] = ctx.blobs.put(json.dumps(baseline).encode())

    # The environment agent, here in the worker, and the files the harness reads.
    env = env_agent.Environment(
        {"calls": task_mod.recordings(ctx.blobs.get, task), "cache": db.decisions(conn, cell.org_id, task.id),
         "home": dev_home, "checkouts": [c["path"] for c in task.sandbox.get("checkouts") or []]},
        model=_model(ctx, key, settings.get("environment") or model, cell, "environment"))
    for name in ("hook.py", "mcp_stub.py"):
        sb.put(f"/tr/{name}", (_HERE / name).read_bytes(), mode=0o755)
    sb.put("/tr/placeholders.json", b"[]")
    for path, data in adapter.files(task_mod.mcp_tools(task)).items():
        sb.put(path, data)

    n = 0

    def set_part(k: int) -> None:  # the relay tags the candidate's calls with the agent run in progress
        nonlocal n
        n = k

    link = ctx.open_relay(sb, ctx.gateway_url, key, lambda: f"{cell.id}/agent-{n}", env.dispatch)
    try:
        _runs(ctx, cell, task, adapter, candidate, sb, link, env, cwd, dev_home, out, set_part)
    finally:
        link.close()
        out.detail["models_called"] = sorted({c["model"] for c in link.calls if c.get("model")})
        db.keep_decisions(conn, cell.org_id, task.id, env.decisions())
        out.blobs["environment"] = ctx.blobs.put(json.dumps(env.log).encode())
        out.detail["environment"] = [{**{k: v for k, v in e.items() if k not in ("stdout", "stderr")},
                                      "stdout": str(e.get("stdout") or "")[:ENV_LOG_CLIP],
                                      "stderr": str(e.get("stderr") or "")[:ENV_LOG_CLIP]} for e in env.log]

    if out.status == "ok":
        found = verifier.run(sb, home or cwd, test_cmd)
        out.detail["verifier"] = {k: found[k] for k in ("exit", "log", "tests", "diffstat")}
        for name, data in found["files"].items():
            out.blobs[f"verifier/{name}"] = ctx.blobs.put(data)


def _runs(ctx: Context, cell, task, adapter, candidate: Candidate, sb, link, env, cwd, dev_home, out: Outcome,
          set_part) -> None:
    conn, settings = ctx.conn, cell.settings
    key = link.key
    sim = _model(ctx, key, settings.get("simulator") or cell.model, cell, "simulator")

    # The original session, as the simulated user saw it, cut by request.
    session = _json_blob(ctx, (task.host.get("session") or {}).get("blob")) or {"events": []}
    source = task.host.get("source") or {}
    first = source.get("first_request_id")
    script = task.script
    before_task = simulator.render_original(session, None, first) if first else ""
    upto = [simulator.render_original(session, first, m.get("request_id")) for m in script]
    after_last = simulator.render_original(session, first, None)
    parts = simulator.task_parts(upto, after_last)
    times = _times(session)

    # The first message: the task's own, with the session before it as text above it.
    slice_ = _json_blob(ctx, (task.sandbox.get("history") or {}).get("blob"))
    budget = int(candidate.window * COMPACT_AT * history.CHARS_PER_TOKEN)
    first_message = task.sandbox.get("input") or ""
    if slice_:
        text, stats = history.text_history(slice_, budget)
        out.detail["history"] = stats
        out.blobs["history"] = ctx.blobs.put(text.encode())
        first_message = history.text_first_message(text, first_message)

    env_vars = {**adapter.env(candidate.model_id), **({"HOME": dev_home} if dev_home else {})}
    started, t0 = task.sandbox.get("started"), ctx.clock()
    clock = (started, t0)  # the session's time at the message sent last, and ours then
    runs, decisions, sent, session_id = [], [], [], None
    message, k = first_message, 0
    stopped = "max_runs"
    for n in range(1, MAX_RUNS + 1):
        set_part(n)
        when = clock[0] + (ctx.clock() - clock[1]) if clock[0] else None
        shown = task.sandbox.get("input") if n == 1 else message  # what the user said, never the history atop it
        sent.append(stamped(shown, when))
        sb.put(harness.MESSAGE, stamped(message, when).encode())
        limit = int(min(RUN_TIMEOUT_S, max(60, SANDBOX_S - (ctx.clock() - t0) - 900)))
        t1 = ctx.clock()
        got = sb.exec(adapter.command(candidate.model_id, effort=settings.get("effort"), session=session_id,
                                      limit=limit, cwd=cwd), timeout=limit + 60, env=env_vars)
        result = adapter.parse(got.stdout)
        session_id = result.session or session_id
        out.blobs[f"runs/{n}"] = ctx.blobs.put(got.stdout.encode())
        runs.append({"message": shown, "clock": when, "seconds": round(ctx.clock() - t1), "ok": result.ok,
                     "error": result.error, "reply": result.reply[:4000],
                     "api_calls": sum(1 for c in link.calls if c["part"] == f"{cell.id}/agent-{n}")})
        held = db.renew(conn, cell)
        if held == "lost":
            out.status, stopped = "lost", "its lease lapsed and another worker has it"
            break
        if held == "cancelled":
            out.status, stopped = "cancelled", "the run was cancelled"
            break
        if got.code is None or got.code == 124 or ctx.clock() - t1 >= limit:
            stopped = f"timeout: the run passed {limit // 60} minutes"
            break
        if not result.ok:
            # no call reached the model (a gateway or provider failure): an error to redo, not an answer to grade
            out.status = "ok" if runs[-1]["api_calls"] else "error"
            stopped = f"{'agent' if runs[-1]['api_calls'] else 'cell'} error: {(result.error or '')[-300:]}"
            if out.status == "error":
                out.error = stopped
            break
        rendered = _rerun(ctx, cell, link, n, sent, runs)
        step = None
        try:
            for _ in range(len(script) + 1):  # a skip moves to the next message without running the agent
                current = script[k] if k < len(script) else None
                so_far = (parts[: k + 1] if current and k < len(upto) else parts) if parts is not None else \
                    [(upto[k] if k < len(upto) else after_last) if current else after_last]
                waiting = True if current else simulator.waiting_on_user(sim, result.reply)
                if not waiting:  # nothing left to send and nothing asked: done, without reading the whole session
                    step = {"action": "end", "message": "", "why": "no messages remain; the candidate is not waiting"}
                else:
                    step = simulator.next_step(sim, before_task, so_far, current,
                                               len(script) - k - 1 if current else 0, rendered)
                decisions.append({**step, "script_index": k if current else None})
                if step["action"] in ("send", "rewrite") and current and times.get(current.get("request_id")):
                    clock = (times[current["request_id"]], ctx.clock())  # when the user sent it in the session
                if step["action"] in ("send", "rewrite", "skip"):
                    k += 1
                if step["action"] != "skip":
                    break
        except ModelError as e:
            out.status, out.error = "error", f"the simulated user gave no answer: {e}"[:500]
            stopped = out.error
            break
        if not step or step["action"] in ("end", "skip"):
            stopped = "the simulated user ended" if step else "no step"
            break
        message = step["message"]
    out.stopped_reason = stopped
    out.detail["runs"] = runs
    out.detail["simulator"] = decisions
    out.detail["session_id"] = session_id


def _rerun(ctx: Context, cell, link, n: int, sent: list[str], runs: list[dict]) -> list[str]:
    """The re-run so far, from the candidate's own session as the gateway rebuilds it once capture holds this
    run's calls; else what the harness itself said, so a slow capture never stops the cell."""
    part = f"{cell.id}/agent-{n}"
    want = sum(1 for c in link.calls if c["part"] == part and c.get("status"))
    deadline = ctx.clock() + CAPTURE_WAIT_S
    while db.calls_captured(ctx.conn, cell.org_id, cell.id, f"agent-{n}") < want and ctx.clock() < deadline:
        ctx.sleep(1.0)
    sessions = db.candidate_sessions(ctx.conn, cell.org_id, cell.id)
    doc = ctx.document_of(cell.org_id, sessions[0]) if sessions else None
    if doc:
        rendered = simulator.render_runs(doc, sent)
        if len(rendered) == len(sent):
            return rendered
    return [f"USER: {m}\n\nCANDIDATE: {r.get('reply') or '(no reply)'}" for m, r in zip(sent, runs)]


def _outputs(ctx: Context, cell: db.Cell, out: Outcome) -> None:
    """The candidate's whole session, rebuilt from capture, kept as its transcript."""
    sessions = db.candidate_sessions(ctx.conn, cell.org_id, cell.id)
    out.detail["candidate_sessions"] = sessions
    if sessions:
        try:
            doc = ctx.document_of(cell.org_id, sessions[0])
        except Exception as e:  # the transcript is the grader's to want; its absence is recorded, not fatal
            out.detail["transcript_error"] = f"{type(e).__name__}: {e}"[:300]
            doc = None
        if doc:
            out.blobs["transcript"] = ctx.blobs.put(gzip.compress(json.dumps(doc).encode()))


def router_document_of(router: str, database_url: str):
    """`router session-doc`, as a function: a session's document rebuilt now from capture."""
    import os
    import subprocess

    def document_of(org_id: str, session_id: str) -> dict | None:
        r = subprocess.run([router, "session-doc", "--org", org_id, "--session", session_id], capture_output=True,
                           env={**os.environ, "DATABASE_URL": database_url}, timeout=600)
        if r.returncode:
            raise RuntimeError(f"router session-doc failed: {r.stderr.decode(errors='replace').strip()[-300:]}")
        return json.loads(gzip.decompress(r.stdout))
    return document_of


