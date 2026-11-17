"""The grader phase of a replay cell (docs/task-replay.md §5.7): after the candidate is done and the verifier
phase has captured its patch and run the tests, one Claude Code run grades it in the same sandbox, with the
repo, the candidate's tree and the toolchain at hand, on the run's grader model. Enterprise's
`eval/taskreplay/replay/grader.py`, ported.

It gets /grader: GRADE.md (the rules and the task type's rubric, `rubrics.py`), the conversation before the
task, the re-run as the user saw it (messages and replies, no tool calls), the candidate's calls to outside
systems with what the environment answered, its whole tool trace for judging whether the synthetic environment
affected the run (environment.txt), the files it wrote outside the checkouts, the reference, and the tests at
the start. None of it is in the sandbox while the candidate works. Its answer comes back in the schema's shape
(Claude Code's --json-schema); the host turns it into a score (`score.py`).

What changed from enterprise's:
  - the re-run, the trace and the files written are read from the candidate's session as the gateway rebuilt
    it from capture (§5.6), not from Claude Code's stream output, so they read the same for every harness;
  - the grader's model calls go through the relay to the gateway, on the Mining key, tagged as the cell's
    `grader` part; its cost is the gateway's (`db.spend`), not Claude Code's own estimate;
  - it always runs in Claude Code: the gateway serves any model there, so enterprise's Codex grader for an
    OpenAI model isn't needed.

The grader runs with its own config dir, so the candidate's hook (which sends Bash to the environment agent)
does not apply: its commands run for real.
"""

from __future__ import annotations

import base64
import json
import re
import shlex
import time

from ..llm import RETRIED
from ..session import Document, path_of
from . import harness, history, rubrics
from .history import _SYNTHETIC, _calls_by_block, _content_text, _result_text, _texts, is_real_user_event
from .simulator import _main
from .task import Read, ReplayTask, text

EFFORT = "high"
BUDGET = (
    5.0  # dollars per cell, Claude Code's --max-budget-usd (it prices the ids it knows; the timeout bounds the rest)
)
TIMEOUT_S = 40 * 60  # inside the cell's lease, which is renewed just before (db.LEASE_S)
# A grader whose model failed it (Claude Code's own retries gave up: "API Error: 503 …", AL-247) is asked once more,
# this long after, before the cell is left ungraded: twice TIMEOUT_S still fits the lease.
ASKS, PAUSE_S = 2, 120
CLAUDE_RETRIES = 15  # Claude Code's own retries of a failed model call: the most it takes (it clamps there; 10 unset)
HISTORY_CHARS = 250_000  # the conversation before the task; the grader reads it with its tools, not all at once
OUTSIDE_CLIP = 6_000
TRACE_RESULT_CLIP = 800  # characters of each tool result in environment.txt
TRACE_MAX = 150_000
WRITTEN_MAX = 2_000_000  # bytes of one file written outside the checkouts, kept for a regrade
DIR = "/grader"
PROMPT = "Read /grader/GRADE.md and grade the candidate as it says. Return the grade as your structured output."
SYSTEM = (
    "You grade a replay of a coding session from inside its sandbox, after the candidate agent has finished. "
    "/grader/GRADE.md has the rules, the task and the rubric."
)
NO_SESSION = (
    "(the candidate's session could not be rebuilt from capture, so its tool calls are not listed: read "
    "its changes in the checkouts)"
)


def _clip(s: str, n: int) -> str:
    return s if len(s) <= n else s[: n // 2] + f"\n[… {len(s) - n:,} characters cut …]\n" + s[-(n // 2) :]


# --- the candidate's session -------------------------------------------------------------


# The session's time `cell.stamped` puts before each message it sends: nothing the candidate was asked.
_STAMP = re.compile(r"^\[Current time: [^\]\n]*\]\n\n")


def _said(e: dict) -> str:
    """A user turn as the candidate got it: its text blocks without the harness's own or the time stamp."""
    return "\n".join(_STAMP.sub("", t) for t in _texts(e) if not _SYNTHETIC.search(t))


def _turns(doc: dict, sent: list[str]) -> list[tuple[str, list[dict]]]:
    """(what a user turn on the main thread said, the main thread's events up to the next one), as the session went.
    The first is the message sent first (`sent[0]`), never the history it carried atop it. A turn the harness
    delivered mid-run (a subagent's message to the main thread, AL-260) is one too, as it came: the turns are
    never paired with the messages sent."""
    events = _main(doc)
    starts = [i for i, e in enumerate(events) if is_real_user_event(e)]
    return [
        (
            sent[0] if k == 0 and sent else _said(events[at]),
            events[at + 1 : (starts[k + 1] if k + 1 < len(starts) else len(events))],
        )
        for k, at in enumerate(starts)
    ]


def _results(doc: dict) -> dict[str, dict]:
    """tool_result blocks by the call they answer: the result as the agent read it."""
    return {
        b.get("toolUseId"): b
        for e in doc.get("events") or []
        for b in e.get("blocks") or []
        if isinstance(b, dict) and b.get("type") == "tool_result"
    }


def _failed(block: dict | None) -> bool:
    return block is not None and str(block.get("isError")).lower() == "true"


# Tools whose input the harness shows the user as it is (Claude Code renders a code review's findings as cards):
# what the candidate said through them is part of what the user saw.
SHOWN_TO_USER = {"ReportFindings"}


def conversation(doc: dict | None, sent: list[str], replies: list[str] = ()) -> str:
    """The re-run as the user saw it: each user turn (`_turns`), then the candidate's replies (its text, and what
    it reported through a tool the harness shows the user, once that call went through). With no session rebuilt,
    each message sent and its run's last reply as the harness gave it."""
    out = []
    if doc is None:
        for message, reply in zip(sent, replies):
            out += [f"[user]\n{message.strip()}", f"[candidate]\n{(reply or '(no reply)').strip()}"]
        return "\n\n".join(out) + "\n"
    calls, results = _calls_by_block(doc), _results(doc)
    for message, events in _turns(doc, sent):
        out.append(f"[user]\n{message.strip()}")
        for e in events:
            if e.get("kind") != "assistant":
                continue
            for b in e.get("blocks") or []:
                if b.get("type") == "text" and (b.get("text") or "").strip():
                    out.append(f"[candidate]\n{b['text'].strip()}")
                elif b.get("type") == "tool_use" and b.get("name") in SHOWN_TO_USER:
                    block = results.get(b.get("id"))
                    got = _content_text(block.get("content")) if block is not None else ""
                    if block is not None and not _failed(block) and not got.lstrip().startswith("<tool_use_error>"):
                        inp = next((c.get("input") for c in calls.get(b.get("id")) or []), b.get("input"))
                        out.append(f"[candidate, shown to the user by {b['name']}]\n{_findings(inp)}")
    return "\n\n".join(out) + "\n"


def _findings(inp) -> str:
    """ReportFindings' findings as a list the user reads: where, what, and how it fails."""
    items = (inp or {}).get("findings") if isinstance(inp, dict) else None
    if not isinstance(items, list):
        return json.dumps(inp, ensure_ascii=False)
    out = []
    for f in items:
        if not isinstance(f, dict):
            continue
        where = f"{f.get('file')}:{f.get('line')}" if f.get("line") is not None else str(f.get("file") or "")
        head = f"- {where} — {f.get('short_summary') or ''}".rstrip(" —")
        body = [
            x
            for x in (
                f.get("summary"),
                f.get("failure_scenario") and f"Fails when: {f['failure_scenario']}",
                f.get("verdict") and f"({f['verdict']})",
            )
            if x
        ]
        out.append(head + ("\n  " + "\n  ".join(body) if body else ""))
    return "\n".join(out) or "(no findings)"


_MARK = {
    "respond": "environment: played back",
    "related": "environment: a related call shown instead",
    "no_access": "environment: refused",
}


def trace(doc: dict | None, sent: list[str], entries: list[dict], notes: list[str] = ()) -> str:
    """environment.txt: every tool call the candidate made (its subagents' under the call that spawned them) with
    the start of its result, marked where the environment agent answered it (played back or refused) and where
    the call failed; `notes` (how the history was given) at the top. A failure inside a command that ends well is
    not marked, so it is all here for the grader to read rather than a list of what a pattern took for errors."""
    out = [*notes]
    if doc is None:
        return "\n\n".join([*out, NO_SESSION]) + "\n"
    handled = {e.get("command"): e.get("decision") for e in entries}
    by_call = {e["tool_use_id"]: e.get("decision") for e in entries if e.get("tool_use_id")}
    calls, results = _calls_by_block(doc), _results(doc)
    spawned = {s.get("toolUseId"): s.get("agentId") for s in doc.get("subagents") or []}
    threads: dict[str, list[dict]] = {}
    for e in doc.get("events") or []:
        if e.get("agentId") and not e.get("abandoned"):
            threads.setdefault(e["agentId"], []).append(e)

    def lines(events: list[dict], seen: set[str]) -> list[str]:
        got = []
        for e in events:
            if e.get("kind") != "assistant":
                continue
            for b in e.get("blocks") or []:
                if b.get("type") != "tool_use":
                    continue
                block = results.get(b.get("id"))
                made = calls.get(b.get("id")) or [{"name": b.get("name"), "input": b.get("input")}]
                for c in made:
                    inp = c.get("input") if isinstance(c.get("input"), dict) else {}
                    command = inp.get("command", inp.get("cmd"))
                    command = " ".join(command) if isinstance(command, list) else command
                    what = command or inp.get("file_path") or inp.get("pattern") or json.dumps(inp)
                    # one call answers the block as the agent read it; a Codex exec's calls each have their own
                    result = (
                        _content_text(block.get("content")) if block is not None and len(made) == 1 else _result_text(c)
                    )
                    error = _failed(block) if len(made) == 1 else bool((c.get("result") or {}).get("isError"))
                    mark = _MARK.get(by_call.get(b.get("id"), handled.get(command)))
                    tags = "".join(f" [{t}]" for t in (mark, "error" if error else None) if t)
                    got.append(
                        f"[{c.get('name')}]{tags}\n$ {str(what)[:400]}\n"
                        f"{_clip(result.strip(), TRACE_RESULT_CLIP) or '(no output)'}"
                    )
                agent = spawned.get(b.get("id"))
                if agent and agent not in seen:
                    got += lines(threads.get(agent) or [], seen | {agent})
        return got

    for n, (message, events) in enumerate(_turns(doc, sent), 1):
        out.append(f"=== user turn {n}: {message.strip()[:300]}")
        out += lines(events, set())
    return _clip("\n\n".join(out), TRACE_MAX) + "\n"


def outside(entries: list[dict]) -> list[dict]:
    """The candidate's calls the environment agent answered for it (shell commands, file reads and MCP/web tools):
    played back from the recordings, answered with a related recorded call (one about the same object, shown whole
    after a note that the call could not run), or refused (no access, or a write, with the input it would have
    written)."""
    out = []
    for e in entries:
        decision = e.get("decision")
        if decision not in ("respond", "related", "no_access"):
            continue  # it ran locally: its output is in the sandbox to see again
        answer = (e.get("stdout") if decision in ("respond", "related") else e.get("stderr")) or ""
        out.append(
            {
                "call": e.get("command"),
                "kind": "tool" if e.get("tool") else "read" if e.get("read") else "shell",
                "answered": {"respond": "played back", "related": "related call shown instead"}.get(
                    decision, "no access"
                ),
                "answer": _clip(str(answer), OUTSIDE_CLIP),
                "why": e.get("why") or "",
            }
        )
    return out


def written(doc: dict | None, checkouts: list[str]) -> list[str]:
    """Files the candidate wrote with a file tool outside every checkout (git diff does not show them)."""
    if doc is None:
        return []
    under = lambda p, d: p == d or p.startswith(d.rstrip("/") + "/")  # noqa: E731
    out: list[str] = []
    for c in Document(doc).calls:
        path = path_of(c) if c.action == "file_write" else None
        if path and path.startswith("/") and not any(under(path, d) for d in checkouts) and path not in out:
            out.append(path)
    return out


# --- the inputs --------------------------------------------------------------------------


def reference_files(read: Read, task: ReplayTask, name: str) -> dict[str, str]:
    """reference/ for the grader: the patch, the document, and a review's findings or an exploration's
    claims with the ids GRADE.md counts by."""
    ref = task.host.get("reference") or {}
    data = ref.get("data") or {}
    files: dict[str, str] = {}
    if data.get("patch_blob"):
        files["reference.patch"] = text(read, data["patch_blob"])
    if data.get("document"):
        files["reference.md"] = data["document"]
    if name == "review" and data.get("findings"):
        files["findings.json"] = json.dumps(
            [{"id": f"R{i + 1}", **f} for i, f in enumerate(data["findings"]) if isinstance(f, dict)], indent=1
        )
    if name == "explore" and data.get("claims"):
        files["claims.json"] = json.dumps(
            [{"id": f"C{i + 1}", **c} for i, c in enumerate(data["claims"]) if isinstance(c, dict)], indent=1
        )
    return files or {"reference.md": "(the reference has no text)"}


def history_notes(stats: dict | None, window: int) -> list[str]:
    """What environment.txt says up front about how the conversation before the task was given."""
    notes = ["The conversation before the task was given as a plain-text transcript in the first message."]
    if stats and (stats.get("results_cut") or stats.get("items_left_out") or stats.get("inputs_cut")):
        notes.append(
            f"It was cut to fit this model's {window:,}-token window: {stats.get('results_cut', 0)} older tool "
            f"results shortened ({stats.get('results_left_out', 0)} left out), {stats.get('inputs_cut', 0)} long "
            f"inputs shortened, and {stats.get('items_left_out', 0)} of the oldest items left out."
        )
    return notes


def inputs(
    read: Read,
    task: ReplayTask,
    doc: dict | None,
    sent: list[str],
    replies: list[str],
    entries: list[dict],
    *,
    work_dir: str,
    has_tests: bool,
    baseline: dict | None,
    notes: list[str] = (),
) -> tuple[str, list[dict], dict[str, str], list[str]]:
    """(rubric name, reference items, {path under /grader: content}, files written outside the checkouts)."""
    ref = task.host.get("reference") or {}
    name = rubrics.rubric_for(task.sandbox.get("task_type") or "", ref)
    items = rubrics.reference_items(name, ref)
    refs = reference_files(read, task, name)
    blob = (task.sandbox.get("history") or {}).get("blob")
    data = read(blob) if blob else None
    if data:
        hist, _ = history.text_history(json.loads(data), HISTORY_CHARS)
    else:
        hist = "(the task starts the session: there was no conversation before it)"
    checkouts = task.sandbox.get("checkouts") or []
    wrote = written(doc, [c["path"] for c in checkouts])
    files = {
        "GRADE.md": rubrics.grade_md(
            name,
            task_type=task.sandbox.get("task_type") or "",
            start_dir=task.sandbox.get("cwd") or task.home or "/",
            checkouts=checkouts,
            work_dir=work_dir,
            reference_files=list(refs),
            ref_items=items,
            has_tests=has_tests,
            has_baseline=baseline is not None,
        ),
        "history.txt": hist,
        "conversation.txt": conversation(doc, sent, replies),
        "outside.json": json.dumps(outside(entries), indent=1),
        "environment.txt": trace(doc, sent, entries, notes),
        "written.txt": "\n".join(wrote) + "\n" if wrote else "(none)\n",
        "schema.json": json.dumps(rubrics.schema(name, [it["id"] for it in items])),
        **{f"reference/{k}": v for k, v in refs.items()},
    }
    if baseline is not None:
        files["baseline.json"] = json.dumps(baseline)
    return name, items, files, wrote


# --- the run -----------------------------------------------------------------------------


def env(model_id: str, folder: str = DIR) -> dict[str, str]:
    """Claude Code's, through the relay, every model it picks pinned to the grader's (or the judge's), with a config
    dir of its own: none of the candidate's hook, settings or MCP servers."""
    out = {
        **harness.CLAUDE_CODE.env(model_id),
        "CLAUDE_CONFIG_DIR": f"{folder}/.claude",
        "CLAUDE_CODE_MAX_RETRIES": str(CLAUDE_RETRIES),
    }
    out.pop("TR_ENV_URL", None)
    return out


def command(
    model_id: str,
    *,
    folder: str = DIR,
    prompt: str = PROMPT,
    system: str = SYSTEM,
    budget: float = BUDGET,
    timeout: int = TIMEOUT_S,
) -> str:
    """One read-only Claude Code run over `folder`, answering in the shape of `folder`/schema.json: the grader's, and
    a study's pairwise judge's (`study/judge.py`)."""
    q = shlex.quote
    return (
        f"mkdir -p {folder}/.claude && cd {folder} && timeout -k 10 {timeout} claude -p {q(prompt)} "
        f"--model {q(model_id)} --effort {EFFORT} --output-format stream-json --verbose "
        f'--json-schema "$(cat {folder}/schema.json)" --append-system-prompt {q(system)} '
        "--allowedTools Read Grep Glob Bash --disallowedTools Edit Write NotebookEdit WebFetch WebSearch Task Agent "
        f"--strict-mcp-config --no-session-persistence --max-budget-usd {budget}"
    )


def parse(stdout: str, code: int | None, stderr: str) -> dict:
    """{answer (None without one), error, turns, unavailable} from Claude Code's stream. `unavailable`: it ended on
    its model failing in a way asking again may mend ("API Error: 503 …", or one with no status), not on its answer."""
    events = []
    for line in stdout.splitlines():
        try:
            events.append(json.loads(line))
        except ValueError:
            continue
    final = next((e for e in reversed(events) if isinstance(e, dict) and e.get("type") == "result"), None) or {}
    answer = final.get("structured_output") if isinstance(final.get("structured_output"), dict) else None
    error = (
        f"claude -p exit {code}: {(stderr or stdout)[-300:]}"
        if not final
        else str(final.get("result") or final.get("subtype"))[:300]
        if final.get("is_error") or not answer
        else None
    )
    failed = re.match(r"API Error:\s*(\d{3})?", str(final.get("result") or "")) if final.get("is_error") else None
    unavailable = bool(failed and (failed.group(1) is None or int(failed.group(1)) in RETRIED))
    return {"answer": answer, "error": error, "turns": final.get("num_turns"), "unavailable": unavailable}


def keep_written(sb, paths: list[str]) -> dict[str, str | None]:
    """The files written outside the checkouts, base64, so a regrade can put them back."""
    kept = {}
    for p in paths:
        q = shlex.quote(p)
        got = sb.exec(f"test -f {q} && [ $(stat -c %s {q}) -le {WRITTEN_MAX} ] && base64 -w0 {q}", timeout=60)
        kept[p] = got.stdout.strip() if got.code == 0 and got.stdout.strip() else None
    return kept


def restore_written(sb, kept: dict[str, str | None]) -> None:
    for p, b64 in kept.items():
        if b64:
            sb.put(p, base64.b64decode(b64))


def run(
    sb,
    read: Read,
    task: ReplayTask,
    model_id: str,
    doc: dict | None,
    sent: list[str],
    replies: list[str],
    entries: list[dict],
    *,
    work_dir: str,
    has_tests: bool,
    baseline: dict | None,
    notes: list[str] = (),
) -> dict:
    """Grade the candidate in `sb`. {grade: grade.json's contents, stream: the grader's own output, written: the
    files kept}."""
    name, items, files, wrote = inputs(
        read, task, doc, sent, replies, entries, work_dir=work_dir, has_tests=has_tests, baseline=baseline, notes=notes
    )
    got = ask(sb, files, model_id, wrote)
    got["grade"] = {"rubric": name, **got["grade"], "reference_items": [it["id"] for it in items]}
    return got


def ask(sb, files: dict[str, str], model_id: str, wrote: list[str]) -> dict:
    """`files` under /grader, the files the candidate wrote outside the checkouts kept, then one Claude Code run over
    them: a task's grader and a study's session grader (`study/grade.py`). {grade: {model, harness, effort, ok, error,
    environment, turns, answer}, stream, written}."""
    for rel, content in files.items():
        sb.put(f"{DIR}/{rel}", content.encode())
    kept = keep_written(sb, wrote) if wrote else {}
    for n in range(ASKS):
        if n:  # its model failed it: asked again from the start, on the files as the candidate left them
            time.sleep(PAUSE_S)
            restore_written(sb, kept)
        got = sb.exec(command(model_id), timeout=TIMEOUT_S + 60, env=env(model_id))
        parsed = parse(got.stdout, got.code, got.stderr)
        if not parsed["unavailable"]:
            break
    answer = parsed["answer"]
    error = None if answer else f"no grade: {parsed['error']}"
    grade = {
        "model": model_id,
        "harness": "claude-code",
        "effort": EFFORT,
        "ok": error is None,
        "error": error,
        "environment": (answer or {}).get("environment"),
        "turns": parsed["turns"],
        "answer": answer,
    }
    return {"grade": grade, "stream": got.stdout, "written": kept}
