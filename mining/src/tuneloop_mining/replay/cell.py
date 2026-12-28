"""One cell (docs/internal/task-replay.md §5): a study's session run (`study/run.py`), its session's prep run by one
model in one harness, in a sandbox started from the session's snapshot with the harness image mounted. Enterprise's
`eval/taskreplay/replay/cell.py` `run`, ported:

  setup      the organization's sandbox setup, its harness image (`harness_image`)
  sandbox    started from the session's snapshot with no network, the harness image mounted; the relay held open in it
  prep       the session's test commands and their baseline, made by its first run
  files      the hook, the MCP stub and the harness's own config
  runs       agent runs, one per message: the first is the session's first message, with any conversation before
             it as text above it; after each, the simulated user decides what comes next, unless the support's
             spend has run past its ceiling (SUPPORT_CEILING_USD)
  verifier   the candidate's own patch (from what stood before its first run), the repo's tests, fail-on-base
  grader     the grader phase its caller passes (`study/grade.py`), in the same sandbox
  outputs    blobs: the patch, the candidate's rebuilt session, the environment's log, each run's own output,
             the grader's; what came of it, its score, its costs as the gateway priced them, for its caller to write

Every model call goes through the gateway on the organization's Mining key,
marked as a replay and tagged with the cell's part, so its costs are sums of
`requests` (§7). The candidate's and the grader's calls go through the relay;
the simulated user's and the environment agent's from here.
"""

from __future__ import annotations

import gzip
import json
import threading
import time
from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from functools import partial
from pathlib import Path

import requests

from .. import db as mining_db
from ..llm import Model, TooLong, Unavailable
from ..messages import Declined, ModelError
from ..sandbox import Limits, Provider, SandboxError, SandboxUnavailable
from ..session import unix
from ..start import home_of
from . import (
    attachments,
    cli_stub,
    db,
    env_agent,
    grader,
    harness,
    harness_image,
    history,
    instructions,
    prep,
    relay,
    simulator,
    stand_ins,
    verifier,
)
from . import task as task_mod

PREP_VERSION = 3  # 2: the baseline runs with the stand-ins there; 3: a test command per project, as frozen
# The simulated user's answers in a row to one message that end the run as blocked, the third unsent: each is a
# whole agent run, and a candidate that asks again after two is stuck on something answers don't supply.
ANSWERS_BLOCKED = 3
COMPACT_AT = 0.8  # a text history's share of the candidate's window
# The simulated user's context's share of its model's window; the rest is for its system prompt, the message it
# decides on and its answer. Past it, the oldest blocks go brief (`simulator.Shown`).
SIM_CONTEXT_AT = 0.8
# The simulated user's model out (busy, or the gateway out of reach) past its own retries (`llm.Unavailable`): the
# run holds its sandbox and lease and asks again, a pause apart, for up to this long, then ends in an error. A busy
# spell on Bedrock lasts minutes, and an errored run loses what it spent and its pair (AL-247).
SIM_WAIT_S, SIM_PAUSE_S = 30 * 60, 60
# The candidate's session is rebuilt from capture, by the session its harness reported, and capture writes behind
# the calls: a rebuild is tried after each delay in turn until it holds the agent run just ended
# (`simulator.holds_runs`). After each agent run, for the simulated user, which reads the replies the harness
# printed if capture never catches up; for the grader and the transcript kept, for longer, the first try at once
# (the verifier phase ran since), and then graded on what capture held (AL-263). Never counted in capture by the
# cell's header: no index holds it, so each count read all of `requests`.
RERUN_TRIES = (3.0, 5.0, 10.0)
TRANSCRIPT_TRIES = (0.0, 5.0, 10.0, 20.0, 30.0)
ENV_LOG_CLIP = 1500
# How often a study run's progress is written while it runs, whether or not it changed (`Progress`): its pages call
# a run quiet once a few of these have gone unwritten.
PROGRESS_S = 30.0
# Of a study run's model calls, how many its live call list holds (AL-297): the latest. All of them come with the
# transcript once the run ends.
RECENT_CALLS = 100
DEFAULT_WINDOW = 200_000  # Claude Code's own for an id it doesn't know, and the gateway declares nothing
LONG_WINDOW = 1_000_000  # an id the gateway lists as `[1m]`
_HERE = Path(__file__).resolve().parent


# What the simulated user and the environment agent (the run's support) may spend, as the gateway priced it, before
# the run stops ahead of its next decision. S8 (the second study): one candidate's support cost $182.61 beside its own
# $34.88, the simulated user rewriting the whole session to the cache on every call. A ceiling only, never a multiple
# of the candidate's spend: that stopped only candidates cheaper than their support, so a comparison graded them on
# less of the session than the run beside them.
SUPPORT_CEILING_USD = 100.0


@dataclass(frozen=True)
class RunLimits:
    """How long a cell may go."""

    max_runs: int | None  # agent runs; None: one per user turn (the first message, then each in the script),
    # and the simulated user's answers to it beside
    run_timeout_s: int  # one agent run
    sandbox_s: int  # the sandbox's life
    grade: bool  # whether the grader phase runs after the verifier phase
    support_ceiling_usd: float = SUPPORT_CEILING_USD  # what support may spend
    # Whether the repo's tests run: the baseline in prep, and the suite and fail-on-base in the verifier phase. Off,
    # the verifier phase takes the candidate's patches only, and the grader is told the tests were not run.
    tests: bool = True


# A study's session run (docs/internal/studies.md) sends every user turn of the session. Generous on purpose: no session is
# dropped for its length (docs/internal/studies.md, decisions). Graded by the session grader its run passes
# (`study/grade.py`). No tests for now (AL-277): a cold build of the suite twice in setup and twice more after the
# candidate cost most of a run on a laptop; the gates that read them are off with them (`score.SESSION_GATES`).
SESSION_LIMITS = RunLimits(None, 2 * 3600, 24 * 3600, grade=True, tests=False)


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
class ToGrade:
    """What a grader phase reads once the candidate is done: its sandbox, its rebuilt session, and what its runs and
    the verifier phase left (`study/grade.py`)."""

    sb: object
    read: Callable[[str], bytes | None]
    task: task_mod.ReplayTask
    model_id: str  # the grader's, as Claude Code names it
    doc: dict | None  # the candidate's session, rebuilt from capture
    runs: list[dict]
    entries: list[dict]  # the environment agent's log
    files: dict[str, bytes]  # what the verifier phase left
    baseline: dict | None
    work_dir: str
    notes: list[str]
    detail: dict  # the cell's detail so far: its simulated user's decisions, its verifier phase
    tests_run: bool = True  # whether the repo's tests ran (`RunLimits.tests`)


@dataclass
class Outcome:
    status: str  # ok | error | cancelled | waiting | lost
    stopped_reason: str | None = None
    error: str | None = None
    detail: dict = field(default_factory=dict)
    blobs: dict = field(default_factory=dict)
    score: float | None = None  # None for an ok cell: ungraded
    verdict: str | None = None  # resolved | partial | unresolved | ungraded
    checks: list = field(default_factory=list)  # the grade's gates and criteria (`score.evaluate`)


class Progress:
    """What a running study run's pages show of it (docs/internal/studies.md, "A run's progress"; AL-268): its phase (setup,
    agent, simulator, verifier, grader) with what the phase says of itself (its agent run and the session's user
    message it is on), the model calls the relay passed on in the phase's part and when the latest of any came, and
    the environment's answers. `write` takes each snapshot, at once on every phase and then every `PROGRESS_S` while
    `ticking`, changed or not. A replay cell has none to write, and its phases are kept and never written.

    The timer writes from a thread of its own on the run's connection, which psycopg serializes; a write that fails
    is left for the next, never the run's error."""

    def __init__(self, write: Callable[[dict], None] | None = None, clock: Callable[[], float] = time.time):
        self._write = write
        self._lock = threading.Lock()
        self._since = clock()  # this attempt's start: an earlier attempt's time is not this one's
        self._phase: dict = {"phase": "setup"}
        self._part: str | None = None
        self._on: dict[str, int] = {}  # the session's message each agent run's part was on
        self._calls: list[dict] = []
        self._log: list[dict] = []

    def watch(self, calls: list[dict], log: list[dict]) -> None:
        """The relay's calls and the environment's answers, read as they grow."""
        self._calls, self._log = calls, log

    def phase(self, phase: str, part: str | None = None, **fields) -> None:
        """A phase begun, written at once: `part` is the relay's tag for its calls, when it has calls of its own."""
        with self._lock:  # never half of it in a snapshot the timer takes
            self._phase, self._part = {"phase": phase, **fields}, part
            if part and fields.get("message") is not None:
                self._on[part] = fields["message"]
        self.write()

    def snapshot(self) -> dict:
        calls = list(self._calls)
        at = [c["at"] for c in calls if c.get("at") is not None]
        model = [c for c in calls if relay.is_model_path(str(c.get("path") or ""))]
        return {
            **self._phase,
            "since": self._since,
            "calls": sum(1 for c in calls if c.get("part") == self._part) if self._part else None,
            "last_call_at": max(at) if at else None,
            "answers": len(self._log),
            "model_calls": len(model),
            "recent_calls": [self._row(c) for c in model[-RECENT_CALLS:]],
        }

    def _row(self, call: dict) -> dict:
        """One model call for the run's live call list: when it came and ended, the session's message it was on
        (or the grader's), and what its reply asked for. Only what it has: no end while it is answered."""
        part, reply = str(call.get("part") or ""), call.get("reply") or {}
        row = {
            "at": call.get("at"),
            "ended": call.get("ended"),
            "message": self._on.get(part),
            "grader": True if part.endswith("/grader") else None,
            "status": call.get("status"),
            "error": call.get("error") or reply.get("error"),
            "tools": reply.get("tools") or None,
            "text": reply.get("text"),
            "output_tokens": reply.get("output_tokens"),
        }
        return {k: v for k, v in row.items() if v is not None}

    def write(self) -> None:
        if self._write is None:
            return
        with self._lock:  # one snapshot at a time, so the timer's never lands after a newer phase's
            try:
                self._write(self.snapshot())
            except Exception as e:  # its pages a beat behind, never the run's error
                print(f"progress not written: {type(e).__name__}: {e}"[:300], flush=True)

    def ticking(self, every: float = PROGRESS_S):
        """Written now, then every `every` until the block ends."""
        return beating(self.write, every, self)


@contextmanager
def beating(write: Callable[[], None], every: float = PROGRESS_S, value=None):
    """`write` now, then every `every` from a thread of its own until the block ends: a study run's progress
    (`Progress`), and a session prep's (`study.prep.Steps`)."""
    stop = threading.Event()

    def tick() -> None:
        while not stop.wait(every):
            write()

    write()
    timer = threading.Thread(target=tick, daemon=True, name="progress")
    timer.start()
    try:
        yield value
    finally:
        stop.set()
        timer.join()


def stamped(message: str, when: float | None) -> str:
    """The message as sent, with the original session's time at it first. The sandbox's clock (and so the date
    in the harness's own prompt) is today's: a model that takes "today" from it misjudges anything the session
    dated relative to now (a deadline, "last week")."""
    if not when:
        return message
    return f"[Current time: {datetime.fromtimestamp(when, UTC).strftime('%a %Y-%m-%d %H:%M UTC')}]\n\n{message}"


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


# Why a run stops when its lease says it is no longer this worker's to go on with.
_HELD = {"cancelled": "the run was cancelled", "lost": "its lease lapsed and another worker has it"}


class _Held(Exception):
    """The lease, renewed while the simulated user waited, is no longer this worker's: `held` says why."""

    def __init__(self, held: str):
        super().__init__(held)
        self.held = held


class _Patient:
    """The simulated user's model, asked again while it is unavailable, `SIM_PAUSE_S` apart and for up to
    `SIM_WAIT_S` in all, the lease renewed at each pause; then its error stands. Any other failure stands at once.

    `chars_per_token`: what its latest prompt came to, as the gateway counted it, for the next one's budget: code
    and JSON can run well under the assumed `history.CHARS_PER_TOKEN` (2.35 on one long session), which it starts
    at and never goes above."""

    def __init__(self, model, ctx: Context, renew: Callable[[], str]):
        self.model, self.ctx, self.renew = model, ctx, renew
        self.chars_per_token: float = history.CHARS_PER_TOKEN

    def structured(self, system: str, context: list[str], prompt: str, tool: dict, **kw):
        deadline = None
        while True:
            try:
                answer = self.model.structured(system, context, prompt, tool, **kw)
                if answer.prompt_tokens:
                    sent = len(system) + sum(map(len, context)) + len(prompt) + len(json.dumps(tool))
                    self.chars_per_token = min(history.CHARS_PER_TOKEN, sent / answer.prompt_tokens)
                return answer
            except Unavailable:
                now = self.ctx.clock()
                deadline = now + SIM_WAIT_S if deadline is None else deadline
                if now >= deadline:
                    raise
            self.ctx.sleep(SIM_PAUSE_S)
            if (held := self.renew()) != "mine":
                raise _Held(held)


def run(
    ctx: Context,
    cell: db.Cell,
    task: task_mod.ReplayTask,
    limits: RunLimits,
    renew: Callable[[], str],
    grade: Callable,
    wait_unserved: bool = False,
    progress: Progress | None = None,
) -> Outcome:
    """The cell, end to end. Its row is the caller's to write.

    A study's session run (`study/run.py`) passes its session's prep as the task, `SESSION_LIMITS`, its own
    lease's renewal (`renew`: `mine`, `cancelled` or `lost`) and its own grader phase (`grade`: `(ToGrade, Outcome,
    put) -> None`); `wait_unserved` while its draft is new, since the gateway serves a draft only from its next
    reconcile: an unserved model then waits rather than ending the run; and the `Progress` its pages read, told of
    each phase here."""
    conn = ctx.conn
    progress = progress or Progress()
    setup = mining_db.setup(conn, cell.org_id)
    if setup is None or not setup.mining_key:
        return Outcome("error", error="no sandbox setup, or no mining model chosen")
    adapter = harness.ADAPTERS[cell.harness]  # replay_runs' check holds the harness to one of them
    snapshot = task.sandbox.get("snapshot") or {}
    if snapshot.get("provider") != setup.provider:
        return Outcome(
            "error",
            error=f"the session was prepped on {snapshot.get('provider')} sandboxes, and the "
            f"organization now runs {setup.provider}",
        )
    key = ctx.mining_key_of(setup)
    try:
        listed = ctx.listing_of(ctx.gateway_url, key)
    except (requests.RequestException, ValueError) as e:
        return Outcome("error", error=f"the gateway's model listing: {type(e).__name__}: {e}"[:500])
    window = window_of(cell.model, listed)
    if window is None:
        if wait_unserved:
            return Outcome("waiting", error=f"the gateway has not loaded {cell.model} yet")
        return Outcome("error", error=f"the gateway does not serve {cell.model} to this organization")
    grader_model = cell.settings.get("grader") or setup.mining_model
    for role, m in (
        ("simulated user", cell.settings.get("simulator") or cell.model),
        ("environment agent", cell.settings.get("environment") or cell.model),
        ("grader", grader_model),
    ):
        if window_of(m, listed) is None:
            return Outcome("error", error=f"the gateway does not serve the {role}'s model, {m}, to this organization")
    sim_window = window_of(cell.settings.get("simulator") or cell.model, listed) or DEFAULT_WINDOW
    provider: Provider = ctx.provider_of(setup)
    state, ref = harness_image.ensure(conn, provider, cell.org_id)
    if state == "wait":
        return Outcome("waiting", error="its harness image is being built")
    if state != "ok":
        return Outcome("error", error=f"its harness image could not be built: {ref}")
    # A sandbox provider that doesn't answer is its own failure, not the run's (AL-291): the run waits, to be made
    # again from the start, and keeps nothing of this attempt.
    try:
        sb = harness_image.start(
            provider,
            snapshot["ref"],
            ref,
            limits=Limits(cpu=2, memory_mb=8192, timeout_s=limits.sandbox_s),
            labels={"tuneloop.dev/org": cell.org_id, "tuneloop.dev/kind": "replay-cell"},
        )
    except SandboxUnavailable as e:
        return Outcome("waiting", error=f"{type(e).__name__}: {e}"[:500])
    out = Outcome("ok")
    candidate = Candidate(adapter.model_id(cell.model, listed), window)
    grader_id = harness.CLAUDE_CODE.model_id(grader_model, listed)  # the grader is always Claude Code
    seen: dict = {}  # the candidate's rebuilt session, once the grader has read it
    try:
        _replay(
            ctx, cell, task, adapter, candidate, grader_id, sb, key, out, seen, limits, renew, grade,
            sim_window, progress,
        )  # fmt: skip
    except SandboxUnavailable as e:
        out.status, out.error = "waiting", f"{type(e).__name__}: {e}"[:500]
    except (SandboxError, relay.RelayError, verifier.RecordError, OSError) as e:
        out.status, out.error = "error", f"{type(e).__name__}: {e}"[:500]
    finally:
        sb.close()
    if out.status != "waiting":
        _outputs(ctx, cell, out, seen)
    return out


def _replay(
    ctx: Context,
    cell: db.Cell,
    task: task_mod.ReplayTask,
    adapter,
    candidate: Candidate,
    grader_id: str,
    sb,
    key: str,
    out: Outcome,
    seen: dict,
    limits: RunLimits,
    renew: Callable[[], str],
    grade: Callable,
    sim_window: int = DEFAULT_WINDOW,
    progress: Progress | None = None,
) -> None:
    conn, settings, model = ctx.conn, cell.settings, cell.model
    progress = progress or Progress()
    home, cwd = task.home, task.sandbox.get("cwd") or task.home or "/"
    dev_home = home_of(cwd)
    # files the recordings read that the sandbox lacks: there, empty, before anything runs (docs/internal/task-replay.md §5.2)
    placeholders = stand_ins.make(sb, task, ctx.blobs.get, dev_home)

    # What a task's cells share, made by its first. A run with no tests neither reads nor keeps it: kept with none, it
    # would serve none once its runs have tests again.
    tests, baseline = [], None
    if limits.tests:
        made = db.prep(conn, cell.org_id, task.id, PREP_VERSION)
        if made is None:
            tests = prep.tests_of(sb, task.sandbox, home) if home else []
            made = (tests, prep.baseline(sb, home, tests, dev_home) if home else None)
            db.keep_prep(conn, cell.org_id, task.id, PREP_VERSION, tests=made[0], baseline=made[1])
        tests, baseline = made
    out.detail["settings"] = {
        "harness": cell.harness,
        "effort": settings.get("effort"),
        "history_mode": "text",
        "model_id": candidate.model_id,
        "window": candidate.window,
        "support_models": {r: settings.get(r) for r in ("simulator", "environment", "grader")},
        "baseline": baseline is not None,
        "tests": [{"workdir": t.get("workdir") or "", "command": t["command"]} for t in tests],
    }
    if baseline is not None:
        out.blobs["baseline"] = ctx.blobs.put(json.dumps(baseline).encode())

    # The environment agent, here in the worker, and the files the harness reads.
    env = env_agent.Environment(
        {
            "calls": task_mod.recordings(ctx.blobs.get, task),
            "cache": db.decisions(conn, cell.org_id, task.id),
            "home": dev_home,
            "checkouts": [c["path"] for c in task.sandbox.get("checkouts") or []],
            "programs": task_mod.learned(task),
        },
        model=_model(ctx, key, settings.get("environment") or model, cell, "environment"),
    )
    for name in ("hook.py", "mcp_stub.py"):
        sb.put(f"/tr/{name}", (_HERE / name).read_bytes(), mode=0o755)
    for path, data in cli_stub.files(task_mod.programs(task), harness.TR).items():  # first on every run's PATH
        sb.put(path, data, mode=0o755)
    sb.put("/tr/placeholders.json", json.dumps(placeholders).encode())
    memory = instructions.memory(task)  # where the session's memory index was laid in (`stand_ins.make`)
    for path, data in adapter.files(candidate.model_id, candidate.window, task_mod.mcp_tools(task), memory).items():
        sb.put(path, data)

    part = ["agent-0"]  # what the relay tags the calls with: the agent run in progress, then the grader

    def set_part(k: int) -> None:
        part[0] = f"agent-{k}"

    # What the candidate starts on, once prep and the files above are in place: its work is what changes from here.
    stood = verifier.record(sb, home or cwd, dev_home, others=task.other_repos)
    link = ctx.open_relay(
        sb, ctx.gateway_url, key, lambda: f"{cell.id}/{part[0]}", env.dispatch, only_model=candidate.model_id
    )
    progress.watch(link.calls, env.log)
    try:
        _runs(
            ctx, cell, task, adapter, candidate, sb, link, env, cwd, dev_home, out, set_part, limits, renew, sim_window,
            follow=lambda: verifier.follow(sb, home or cwd, dev_home, others=task.other_repos), progress=progress,
            changed=lambda: verifier.changed(sb, home or cwd, dev_home, stood=stood),
        )  # fmt: skip
        if out.status == "ok":
            progress.phase("verifier")
            found = verifier.run(sb, home or cwd, tests, dev_home, stood=stood)
            out.detail["verifier"] = {k: found[k] for k in ("exit", "log", "tests", "diffstat", "patches")}
            for name, data in found["files"].items():
                out.blobs[f"verifier/{name}"] = ctx.blobs.put(data)
            if limits.grade:
                part[0] = "grader"
                progress.phase("grader", part=f"{cell.id}/grader")
                _grade(
                    ctx,
                    cell,
                    task,
                    grader_id,
                    candidate,
                    sb,
                    env.log,
                    found["files"],
                    baseline,
                    home or cwd,
                    out,
                    seen,
                    renew,
                    grade,
                    tests_run=limits.tests,
                )
    finally:
        link.close()
        agents = f"{cell.id}/agent-"
        out.detail["models_called"] = sorted(
            {c["model"] for c in link.calls if c.get("model") and str(c.get("part") or "").startswith(agents)}
        )
        db.keep_decisions(conn, cell.org_id, task.id, env.decisions())
        out.blobs["environment"] = ctx.blobs.put(json.dumps(env.log).encode())
        out.detail["environment"] = [
            {
                **{k: v for k, v in e.items() if k not in ("stdout", "stderr")},
                "stdout": str(e.get("stdout") or "")[:ENV_LOG_CLIP],
                "stderr": str(e.get("stderr") or "")[:ENV_LOG_CLIP],
            }
            for e in env.log
        ]


def _grade(
    ctx: Context,
    cell,
    task,
    grader_id: str,
    candidate: Candidate,
    sb,
    entries: list[dict],
    files: dict[str, bytes],
    baseline: dict | None,
    work: str,
    out: Outcome,
    seen: dict,
    renew: Callable[[], str],
    grade: Callable,
    *,
    tests_run: bool = True,
) -> None:
    """The grader phase, in the same sandbox, then the score (§5.7), on the candidate's session as capture holds it
    (`TRANSCRIPT_TRIES`): `grade`, a study's session run's (`study/grade.py`)."""
    held = renew()  # the grader can take most of a lease
    if held != "mine":
        out.status, out.stopped_reason = held, _HELD[held]
        return
    runs = out.detail.get("runs") or []
    seen["doc"] = doc = _candidate_document(ctx, cell, out, TRANSCRIPT_TRIES)
    notes = grader.history_notes(out.detail.get("history"), candidate.window) if out.detail.get("history") else []
    g = ToGrade(
        sb=sb,
        read=ctx.blobs.get,
        task=task,
        model_id=grader_id,
        doc=doc,
        runs=runs,
        entries=entries,
        files=files,
        baseline=baseline,
        work_dir=(files.get("work_dir") or b"").decode(errors="replace").strip() or work,
        notes=notes,
        detail=out.detail,
        tests_run=tests_run,
    )
    grade(g, out, ctx.blobs.put)


def _runs(
    ctx: Context,
    cell,
    task,
    adapter,
    candidate: Candidate,
    sb,
    link,
    env,
    cwd,
    dev_home,
    out: Outcome,
    set_part,
    limits: RunLimits,
    renew: Callable[[], str],
    sim_window: int = DEFAULT_WINDOW,
    follow: Callable[[], None] | None = None,
    progress: Progress | None = None,
    changed: Callable[[], bool | None] | None = None,
) -> None:
    """The candidate's runs, one per user message the simulated user sends; `follow` after each (the branches'
    tips, `verifier.follow`). `changed`: whether the candidate has changed anything yet (`verifier.changed`; None:
    it can't tell), asked before a final decision while a nudge may be opened."""
    progress = progress or Progress()
    settings = cell.settings
    key = link.key
    sim = _Patient(_model(ctx, key, settings.get("simulator") or cell.model, cell, "simulator"), ctx, renew)

    # The original session, as the simulated user saw it, cut by request.
    session = _json_blob(ctx, (task.host.get("session") or {}).get("blob")) or {"events": []}
    source = task.host.get("source") or {}
    first = source.get("first_request_id")
    script = task.script
    before_task = simulator.render_original(session, None, first) if first else ""
    asked = [m.get("request_id") for m in script]
    parts, brief_parts = (simulator.task_parts(session, first, asked, brief=b) for b in (False, True))
    sim_blocks = simulator.Shown()  # what the simulated user has been sent, in the order it was sent
    sim_asked = simulator.Asked()  # and in which messages, with what each decision was asked

    def sim_budget() -> int:
        """The most characters its blocks may take, beside the session before the task."""
        return int(sim_window * SIM_CONTEXT_AT * sim.chars_per_token) - len(simulator.before_block(before_task))

    times = _times(session)

    # The first message: the task's own, naming the files it carried (`attachments.py`), with the session before
    # it as text above it.
    slice_ = _json_blob(ctx, (task.sandbox.get("history") or {}).get("blob"))
    budget = int(candidate.window * COMPACT_AT * history.CHARS_PER_TOKEN)
    carried = task.sandbox.get("input_attachments") or []
    said = attachments.point(task.sandbox.get("input") or "", carried)
    attachments.put(sb, ctx.blobs.get, carried)
    first_message = said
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
    # The final decision's (AL-264): the messages skipped and not sent since, by script index; whether it nudged.
    skipped, nudged = [], False
    session_changed = _reference_changes(task)
    stopped = "max_runs"
    # a session run: each user turn and the simulated user's answers after it, which ANSWERS_BLOCKED already ends;
    # so an answer never takes a turn's run, nor goes unsent after the last (AL-243)
    max_runs = limits.max_runs or (len(script) + 1) * ANSWERS_BLOCKED
    for n in range(1, max_runs + 1):
        set_part(n)
        # the session's user message it is on: the first, then each the script has had sent (or skipped), an answer
        # to the candidate staying on the message it answers within
        on = {"agent_run": n, "message": k + 1, "messages": len(script) + 1}
        progress.phase("agent", part=f"{cell.id}/agent-{n}", **on)
        when = clock[0] + (ctx.clock() - clock[1]) if clock[0] else None
        shown = said if n == 1 else message  # what the user said, never the history atop it
        sent.append(stamped(shown, when))
        sb.put(harness.MESSAGE, stamped(message, when).encode())
        limit = int(min(limits.run_timeout_s, max(60, limits.sandbox_s - (ctx.clock() - t0) - 900)))
        t1 = ctx.clock()
        got = sb.exec(
            adapter.command(
                candidate.model_id,
                effort=settings.get("effort"),
                session=session_id,
                limit=limit,
                cwd=cwd,
                name=cell.id,
            ),
            timeout=limit + 60,
            env=env_vars,
        )
        result = adapter.parse(got.stdout)
        session_id = result.session or session_id
        # as each run ends, so a cell that breaks off later still keeps the session it rebuilds its transcript from
        out.detail["session_id"], out.detail["runs"] = session_id, runs
        out.blobs[f"runs/{n}"] = ctx.blobs.put(got.stdout.encode())
        runs.append(
            {
                "message": shown,
                "clock": when,
                "seconds": round(ctx.clock() - t1),
                "ok": result.ok,
                "error": result.error,
                "reply": result.reply[:4000],
                "api_calls": sum(1 for c in link.calls if c["part"] == f"{cell.id}/agent-{n}"),
            }
        )
        if follow:
            follow()
        held = renew()
        if held != "mine":
            out.status, stopped = held, _HELD[held]
            break
        if got.code is None or got.code == 124 or ctx.clock() - t1 >= limit:
            stopped = f"timeout: the run passed {limit // 60} minutes"
            break
        if not result.ok:
            # no call reached the model (none made, or the gateway refused each, as for a key it won't serve; a
            # model listing served is none): an error to redo, not an answer to grade
            served = any(
                c["part"] == f"{cell.id}/agent-{n}"
                and relay.is_model_path(c.get("path"))
                and 200 <= (c.get("status") or 0) < 300
                for c in link.calls
            )
            out.status = "ok" if served else "error"
            stopped = f"{'agent' if served else 'cell'} error: {(result.error or '')[-300:]}"
            if out.status == "error":
                out.error = stopped
            break
        progress.phase("simulator", part=f"{cell.id}/agent-{n}", **on)
        rendered, rendered_brief = _rerun(ctx, cell, session_id, sent, runs)
        if overspent := _support_overspent(ctx, cell, limits):
            stopped = overspent
            break
        step, about = None, None
        try:
            for _ in range(len(script) + 1):  # a skip moves to the next message without running the agent
                step = None
                current = script[k] if k < len(script) else None
                so_far = parts[: k + 1] if current else parts
                show = partial(sim_blocks.blocks, so_far, rendered, brief_parts=brief_parts, brief_runs=rendered_brief)
                blocks = show(budget=sim_budget() - sim_asked.ask_chars())
                remaining = len(script) - k - 1 if current else 0
                # Once no message is left, the final decision reads both sessions as the others do (AL-264): a cheap
                # look at the last reply took a candidate that agreed a plan and stopped for one that had finished.
                # It may send a message it skipped, and nudge a candidate that changed nothing where the session did.
                held = {} if current else {simulator.number(i): i for i in skipped}
                nudge = bool(not current and not nudged and session_changed and changed and changed() is False)
                while step is None:
                    try:
                        step = simulator.next_step(
                            sim,
                            before_task,
                            blocks,
                            current,
                            remaining,
                            sim_asked,
                            held={n: script[i] for n, i in held.items()},
                            nudge=nudge,
                        )
                    except TooLong:  # the budget is an estimate: squeeze what was refused, until nothing is left to
                        size = sum(map(len, blocks))
                        blocks = show(budget=size - 1)
                        if sum(map(len, blocks)) >= size:
                            raise
                about = held[step["held"]] if step.get("held") is not None else (k if current else None)
                decisions.append({**step, "script_index": about})
                sim_blocks.decided(step, about)
                if current and step["action"] == "skip":
                    skipped.append(k)
                if step.get("held") is not None:
                    skipped.remove(about)
                nudged = nudged or step["action"] == "nudge"
                if step["action"] in ("send", "rewrite") and current and times.get(current.get("request_id")):
                    clock = (times[current["request_id"]], ctx.clock())  # when the user sent it in the session
                if current and step["action"] in ("send", "rewrite", "skip"):
                    k += 1
                if step["action"] != "skip":
                    break
        except _Held as e:  # while the simulated user waited on its model
            out.status, stopped = e.held, _HELD[e.held]
            break
        except Declined as e:
            # the run ends here, graded on what the candidate did, as a blocked one is: run again, the same decision
            # may be declined again
            stopped = f"the simulated user gave no answer: {e}"[:500]
            break
        except simulator.Unoffered as e:  # so too a choice its decision doesn't offer, made twice
            stopped = f"the simulated user {e}"[:500]
            break
        except ModelError as e:
            out.status, out.error = "error", f"the simulated user gave no answer: {e}"[:500]
            stopped = out.error
            break
        if not step or step["action"] in ("end", "skip"):
            stopped = "the simulated user ended" if step else "no step"
            break
        if step["action"] == "answer" and _answers_in_a_row(decisions) >= ANSWERS_BLOCKED:
            why = f"the simulated user answered the candidate {ANSWERS_BLOCKED} times in a row"
            # as it came out: the run ends here, and this answer is never sent
            decisions[-1] = {**decisions[-1], "action": "blocked", "message": "", "why": f"{why}; unsent: {step}"}
            stopped = f"blocked: {why}"
            break
        if step["action"] == "blocked":
            stopped = f"blocked: {(step.get('why') or '').strip()}"[:500]
            break
        message = step.get("message") or ""
        if step["action"] in ("send", "rewrite") and about is not None:
            # what the developer sent with it is in the sandbox from now on, and the message names where
            carried = script[about].get("attachments") or []
            message = attachments.point(message, carried)
            attachments.put(sb, ctx.blobs.get, carried)
    out.stopped_reason = stopped
    out.detail["runs"] = runs
    out.detail["simulator"] = decisions
    if sim_blocks.brief or sim_blocks.left_out:  # the session outgrew the simulated user's window
        out.detail["simulator_context"] = {
            "brief": sim_blocks.brief,
            "left_out": sim_blocks.left_out,
            "blocks": len(sim_blocks.order),
            "budget_chars": sim_budget(),
        }
    out.detail["session_id"] = session_id


def _reference_changes(task) -> bool:
    """Whether the original session changed files: a study's session run has its prep's reference patches
    (`study/run.py`), a task the patch of its reference."""
    study = (task.host.get("study") or {}).get("reference")
    if study is not None:
        return bool(study.get("patches"))
    return bool(((task.host.get("reference") or {}).get("data") or {}).get("patch_blob"))


def _support_overspent(ctx: Context, cell, limits: RunLimits) -> str | None:
    """Why the run stops for what its simulated user and environment agent have spent (`spend`'s `replay`), once
    capture holds the agent run's calls; None while it keeps within `limits`."""
    support = db.spend(ctx.conn, cell.org_id, cell.id)["replay"]
    if support > limits.support_ceiling_usd:
        return f"support spend: ${support:.2f}, past the ${limits.support_ceiling_usd:.2f} ceiling"
    return None


def _answers_in_a_row(decisions: list[dict]) -> int:
    """How many of the simulated user's last decisions answered the candidate about one message. An answer keeps
    the message, so they run together; a send, rewrite or skip moves to the next."""
    n = 0
    for d in reversed(decisions):
        if d["action"] != "answer" or d.get("script_index") != decisions[-1].get("script_index"):
            break
        n += 1
    return n


def _rerun(ctx: Context, cell, session: str | None, sent: list[str], runs: list[dict]) -> tuple[list[str], list[str]]:
    """The re-run so far, whole and in brief, from the candidate's own session as the gateway rebuilds it once
    capture holds this run (`RERUN_TRIES`); else what the harness itself said, so a slow capture never stops the
    cell."""
    doc, short = _rebuilt(ctx, cell, session, runs, RERUN_TRIES)
    if doc is not None and short is None:
        return simulator.render_runs(doc, sent), simulator.render_runs(doc, sent, brief=True)
    said = [f"USER: {m}\n\nCANDIDATE: {r.get('reply') or '(no reply)'}" for m, r in zip(sent, runs)]
    return said, said


def _rebuilt(
    ctx: Context, cell, session: str | None, runs: list[dict], tries: tuple[float, ...]
) -> tuple[dict | None, str | None]:
    """The candidate's session rebuilt from capture, a rebuild after each of `tries`' delays until one holds its
    `runs` whole (`simulator.holds_runs`, on the last run's reply when it ended well); and None, or why the last
    rebuild falls short (no rebuild at all when it is the only one). (None, None) for a cell whose harness never
    reported a session."""
    if not session:
        return None, None
    last = runs[-1] if runs else {}
    reply = (last.get("reply") or "") if last.get("ok") else ""
    doc, short = None, None
    for delay in tries:
        if delay:
            ctx.sleep(delay)
        try:
            got = ctx.document_of(cell.org_id, session)
        except Exception as e:  # not in capture yet, or not rebuilt: tried again, then read around
            short = f"{type(e).__name__}: {e}"[:300]
            continue
        if got is None:
            short = f"no session {session} in capture"
            continue
        doc = got
        if simulator.holds_runs(doc, len(runs), reply):
            return doc, None
        short = f"the rebuilt session lacks agent run {len(runs)}'s reply"
    return doc, short


def _candidate_document(ctx: Context, cell, out: Outcome, tries: tuple[float, ...]) -> dict | None:
    """The candidate's whole session, rebuilt from capture once it holds every agent run (`tries`), or as capture
    held it at the last try, the cell saying so; None, recorded, when no rebuild came back. The grader and the
    result page read around what is missing."""
    doc, short = _rebuilt(ctx, cell, out.detail.get("session_id"), out.detail.get("runs") or [], tries)
    if short:
        out.detail["capture_behind" if doc is not None else "transcript_error"] = short
    return doc


def _outputs(ctx: Context, cell: db.Cell, out: Outcome, seen: dict) -> None:
    """The candidate's whole session, rebuilt from capture, kept as its transcript: the grader's, or for a cell never
    graded (an error, a cancel), which only the result page reads, one rebuild a moment later."""
    doc = seen["doc"] if "doc" in seen else _candidate_document(ctx, cell, out, RERUN_TRIES[:1])
    if doc:
        out.blobs["transcript"] = ctx.blobs.put(gzip.compress(json.dumps(doc).encode()))


def router_document_of(router: str, database_url: str):
    """`router session-doc`, as a function: a session's document rebuilt now from capture."""
    import os
    import subprocess

    def document_of(org_id: str, session_id: str) -> dict | None:
        r = subprocess.run(
            [router, "session-doc", "--org", org_id, "--session", session_id],
            capture_output=True,
            env={**os.environ, "DATABASE_URL": database_url},
            timeout=600,
        )
        if r.returncode:
            raise RuntimeError(f"router session-doc failed: {r.stderr.decode(errors='replace').strip()[-300:]}")
        return json.loads(gzip.decompress(r.stdout))

    return document_of
