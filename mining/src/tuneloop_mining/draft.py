"""Draft: what a replay of a task needs beyond its snapshot
(docs/internal/session-analytics.md, E7), written as the task's next spec version
(`spec.py`), stage `draft`. Enterprise's `mine/draft.py`, ported.

  input      the task's first message, verbatim, with what in it the sandbox
             can't resolve: images, paths outside the checkout, other
             sessions, URLs, @-mentioned files the starting state lacks
  prefix     the session before the task, loaded as history (a subagent
             starts from its brief, with none)
  replay     the task's later messages, each with the agent's last words
             before it and the developer's answers to its questions: the user
             simulator's script
  captured   calls to systems the sandbox lacks, through the task's end, by
             the rules and by what classify-calls found (`outside.py`): the
             environment agent's material
  reference  a code task's is its snapshot's; any other's is raw material
             (its last answer, the files it changed) that curate writes up

A task starts from its snapshot: the snapshot stage placed it, replayed the
session up to it and dropped what the evidence couldn't place. So nothing is
dropped here. Enterprise's prefilter (approval and machinery starts, context
loads, `other`) is not carried over: the verifier judges such tasks.
"""

from __future__ import annotations

import json
import os
import re
from collections.abc import Callable
from dataclasses import dataclass

from . import reach, rules
from .outside import Files, handles_credentials, heredoc_writes, reached, write_guess, write_settled, written
from .reach import External
from .replay.file_reads import shell_read
from .session import Call, Document, Turn, command_of, path_of
from .snapshot import CODE_TYPES
from .spec import (
    SPEC_VERSION,
    CapturedCall,
    Input,
    Issue,
    Prefix,
    Provenance,
    Reference,
    ReplayMessage,
    Source,
    TaskSpec,
)

DRAFT_VERSION = 2  # 2: reads and writes of files outside the checkouts are captured
REPLY_CLIP = 2000

_IMAGE = re.compile(r"\[Image #\d+\]|\.(png|jpe?g|gif|webp)\b", re.I)
_ABS_PATH = re.compile(r"(?<![\w.:/])(/(?:Users|home|var|private|tmp|opt)/[^\s'\"`)\],;]+)")
_UUID = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b")
_URL = re.compile(r"https?://[^\s)>\]'\",]+")
# A file the developer @-mentions (the harness attaches it): @path, @"path with spaces", @'path'.
_MENTION = re.compile(r"""(?<![\w/])@(?:"([^"\n]+)"|'([^'\n]+)'|([\w~./-]*[\w/-]))""")
# Claude Code's AskUserQuestion result, as the model read it: `"question"="answer"` pairs.
_ANSWERED = re.compile(r'"((?:[^"\\]|\\.)+)"="((?:[^"\\]|\\.)*)"')
_LISTED = re.compile(r'^- "(.+?)"\n\s+Answer: (.+)$', re.M)
_PATH = re.compile(r"(?<![\w.~/-])(?:~|/)[^\s'\"`,;()<>|&]*")
_HOME = re.compile(r"^/(?:Users|home)/[^/]+(?=/|$)")
# The files a patch envelope (Codex's, opencode's apply_patch) adds, changes, deletes or moves to.
_PATCH_FILE = re.compile(r"^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$", re.M)
# What Read shows as more than lines (`replay/hook.py`'s NOT_TEXT): nothing a replay plays back.
_NOT_TEXT = re.compile(r"\.(?:png|jpe?g|gif|webp|bmp|ico|pdf|ipynb)$", re.I)


@dataclass
class Candidate:
    """The task: a `tr_candidates` row."""

    session_id: str
    agent_id: str
    first_request_id: str
    last_request_id: str
    task_type: str
    turns: int
    labels: dict


@dataclass
class Snapshot:
    """The `tr_snapshots` row it is drafted on, and where its checkout is."""

    key: str
    repo: str
    root: str  # where the session started: its checkout, at the developer's path
    cwd: str  # where the session ran: what a relative @-mention is relative to
    state: dict  # the starting state: {checkouts: {root: {files, deleted, base}}, outside: {path: blob}}
    reference: dict | None  # a code task's, when its gates passed
    ended: dict | None  # {rel: blob}: the files the task changed, at its end

    @property
    def checkouts(self) -> dict[str, dict]:
        """Every checkout the sandbox has at the task's start, the start's and
        the worktrees the replay found, each with its own base commit."""
        return {self.root: {}, **(self.state.get("checkouts") or {})}

    def holding(self, path: str) -> str | None:
        """The deepest checkout a path is in."""
        inside = [r for r in self.checkouts if path == r.rstrip("/") or path.startswith(r.rstrip("/") + "/")]
        return max(inside, key=len) if inside else None


def mentions(text: str) -> list[str]:
    """The paths a message @-mentions; a bare word (@someone) is a person."""
    out = [a or b or c for a, b, c in _MENTION.findall(text or "")]
    return list(dict.fromkeys(p for p in out if "/" in p or "." in p))


def input_issues(text: str, snap: Snapshot, present: Callable[[str, str], bool]) -> list[Issue]:
    """What a first message names that the sandbox can't resolve. `present`
    says whether a commit (a checkout's base) has a path (repo-relative)."""
    staged = set(snap.state.get("outside") or {})
    issues = []
    if m := _IMAGE.search(text):
        issues.append(Issue("image", m.group(0)))
    for p in dict.fromkeys(_ABS_PATH.findall(text)):
        if not snap.holding(p) and p not in staged and not _IMAGE.search(p):
            issues.append(Issue("outside_path", p))
    issues += [Issue("session_id", u) for u in dict.fromkeys(_UUID.findall(text))]
    issues += [Issue("github" if "github.com" in u else "url", u) for u in dict.fromkeys(_URL.findall(text))]
    home = _HOME.match(snap.root)
    for m in mentions(text):
        path = home.group(0) + m[1:] if m.startswith("~/") and home else m
        path = os.path.normpath(path if path.startswith("/") else os.path.join(snap.cwd, path))
        root = snap.holding(path)
        if root is None:
            if path not in staged:
                issues.append(Issue("missing_mention", m))
            continue
        checkout, rel = snap.checkouts[root], path[len(root.rstrip("/")) + 1 :]
        if rel and (
            rel in (checkout.get("files") or {})
            or (rel not in (checkout.get("deleted") or []) and checkout.get("base") and present(checkout["base"], rel))
        ):
            continue
        start = snap.root.rstrip("/")
        issues.append(Issue("missing_mention", path[len(start) + 1 :] if path.startswith(start + "/") else path))
    return issues


def answers(calls: list[Call]) -> list[dict]:
    """AskUserQuestion's questions and the developer's answers: decisions that
    arrive as tool results. When no form the harness writes is found, the
    result itself is the answer."""
    out = []
    for c in calls:
        if c.name != "AskUserQuestion":
            continue
        text = c.result or ""
        try:
            got = json.loads(text).get("answers") or {}
        except (ValueError, AttributeError):
            got = {}
        got = got if isinstance(got, dict) else {}
        got = (
            got
            or {q.replace('\\"', '"'): a.replace('\\"', '"') for q, a in _ANSWERED.findall(text)}
            or dict(_LISTED.findall(text))
        )
        for q in (c.input.get("questions") if isinstance(c.input, dict) else None) or []:
            question = q.get("question") if isinstance(q, dict) else None
            if question:
                out.append({"question": question, "answer": got.get(question) if got else text[:500]})
    return out


def replay_script(turns: list[Turn], span: list[Turn]) -> list[ReplayMessage]:
    out = []
    for t in span[1:]:
        before = turns[t.idx - 1]
        out.append(
            ReplayMessage(
                t.request_id,
                rules.redact(t.user),
                rules.redact(before.agent[:REPLY_CLIP]),
                rules.redact(answers(before.calls)),
            )
        )
    return out


def messages(doc: Document, agent_id: str, turns: list[Turn], lo: int, hi: int) -> tuple[str, list[ReplayMessage]]:
    """A span's first message and its later ones, as a draft gives them: a
    main-thread span of turns `lo` to `hi`, or a subagent's run (its brief, and
    none later). What a fix's edit to them is held against."""
    if agent_id != "main":
        return rules.redact(doc.run(agent_id).brief), []
    return rules.redact(turns[lo].user), replay_script(turns, turns[lo : hi + 1])


# --- captured calls ---------------------------------------------------------------------


def _system(kind: str) -> str:
    """The outside system a call reached, for its read/write window: a local
    database's reads and writes are one."""
    return "local-db" if kind.startswith("local-db") else kind


def _scope(ext: External, call: Call) -> tuple[str, frozenset[str]]:
    """(system, paths) a call reached. Outside files are as many systems as
    there are paths: the ones its finding names, and a file tool's own. None
    found means any path."""
    system = _system(ext.kind)
    if ext.kind != "outside-files":
        return system, frozenset()
    named = _PATH.findall(ext.detail or "")
    i = call.input if isinstance(call.input, dict) else {}
    own = next(
        (
            i.get(k)
            for k in ("file_path", "filePath", "notebook_path", "path", "Path", "TargetFile", "AbsolutePath")
            if isinstance(i.get(k), str)
        ),
        None,
    )
    paths = set()
    for raw in named + ([own] if own else []):
        path = _HOME.sub("~", re.split(r"[*?\[{]", raw)[0]).rstrip("/.:")
        if path and path != "/":
            paths.add(path)
    return system, frozenset(paths)


def _overlap(a: tuple[str, frozenset[str]], b: tuple[str, frozenset[str]]) -> bool:
    """Whether a write to one scope can change what a read of the other shows."""
    if a[0] != b[0]:
        return False
    if not a[1] or not b[1]:
        return True
    return any(p == q or q.startswith(p + "/") or p.startswith(q + "/") for p in a[1] for q in b[1])


def _label(scope: tuple[str, frozenset[str]]) -> str:
    return scope[0] + (f" ({', '.join(sorted(scope[1])[:3])})" if scope[1] else "")


def _tilde(path: str) -> str:
    """A path as a scope names it: below the home folder, from `~` (`_scope`)."""
    return _HOME.sub("~", path)


def _resolve(raw: str, snap: Snapshot) -> str:
    """A path a call names, made absolute: `~` is the session's home, and a
    relative one is from where the session ran."""
    home = _HOME.match(snap.root)
    if raw.startswith("~/") and home:
        raw = home.group(0) + raw[1:]
    return os.path.normpath(os.path.join(snap.cwd, raw))


def _named(call: Call, snap: Snapshot) -> tuple[bool, list[str], bool] | None:
    """(whether it wrote, the files it names, made absolute, whether a plain
    shell read named them) for a call that reads or writes files by name: a
    file tool's own path (a Read, a Write, an Edit), a patch's files, the files
    a shell line writes from a heredoc, else the file a plain shell read prints
    (`file_reads.shell_read`)."""
    plain = False
    if call.action == "file_read":
        raw = path_of(call)
        write, paths = False, [raw] if raw and not _NOT_TEXT.search(raw) else []
    elif call.action == "file_write":
        # A patch: Codex's (its input, the shell's too: `crates/core/src/session/codex.rs` `input_of`), opencode's.
        patch = call.input if isinstance(call.input, str) else call.input.get("patchText")
        raw = path_of(call)
        write, paths = True, [raw] if raw else _PATCH_FILE.findall(patch if isinstance(patch, str) else "")
    elif call.action == "shell":
        here = Files._here(call, snap.cwd)
        write, paths = True, [p for p, _, _ in heredoc_writes(command_of(call), here)]
        if not paths and (read := shell_read(command_of(call))):
            raw = read[0]
            write, paths, plain = False, [raw if raw.startswith(("/", "~/")) else os.path.join(here, raw)], True
    else:
        return None
    return write, list(dict.fromkeys(_resolve(raw, snap) for raw in paths)), plain


def file_access(call: Call, snap: Snapshot, kept: frozenset[str] = frozenset()) -> tuple[bool, list[str]] | None:
    """(whether it wrote, the files outside every checkout it reached) for a
    call that reads or writes files by name (`_named`); a plain shell read
    counts only for `kept`. None when it reaches none outside. These are as
    much the developer's machine as what a shell read of them reaches. So are
    `kept`, files in a checkout that git lacks (`start_files`)."""
    got = _named(call, snap)
    if got is None:
        return None
    write, paths, plain = got
    out = [p for p in paths if p in kept or (not plain and snap.holding(p) is None)]
    return (write, out) if out else None


def start_files(
    calls: list[tuple[int | None, bool, Call]], snap: Snapshot, untracked: Callable[[str], bool]
) -> frozenset[str]:
    """The files in a checkout that git lacks there (`untracked`: a gitignored
    handoff) whose first call by name (`_named`) is a read that worked: the
    session found them there, so they are start state git can't give, and
    reached as an outside file is (AL-235). One a call wrote first, or a read
    failed on, may be the session's own."""
    first: dict[str, bool] = {}
    for _, _, call in calls:
        if got := _named(call, snap):
            for path in got[1]:
                first.setdefault(path, got[0] or call.is_error)
    return frozenset(p for p, wrote in first.items() if not wrote and snap.holding(p) and untracked(p))


def captured(
    calls: list[tuple[int | None, bool, Call]],
    classes: dict[str, dict],
    writes: dict[str, bool],
    snap: Snapshot,
    programs: dict[str, str] | None = None,
    untracked: Callable[[str], bool] | None = None,
) -> list[CapturedCall]:
    """Calls to systems the sandbox lacks, from (turn, in_task, call) in order;
    `classes` and `writes` are what classify-calls found, and `programs` the
    ones it named for the organization, which the rules know beside their own
    (AL-236). A call it classified keeps its finding. A file outside every
    checkout of `snap` is one such system per path (`file_access`), and so is a
    file in one that git lacks there (`untracked`), when the session read it
    before it wrote it (`start_files`).

    A replay refuses every write the candidate tries, so the world it meets is
    the one at the task's start. Per system, a read is played back only when it
    shows that world: after the session's last write to it before the task, and
    before the task's own first write to it. Outside that window it is kept but
    `withheld`. A write that failed changed nothing; writes themselves are never
    played back (their inputs can carry the original's work). A shell line
    that reaches several systems reads all of them, and writes each that one
    of its writing parts reaches."""
    kept = start_files(calls, snap, untracked) if untracked else frozenset()
    rows = []
    for turn, in_task, call in calls:
        cmd = command_of(call)
        f = classes.get(call.id)
        if f and f.get("outside", True) and f.get("kind", "none") != "none":
            # the model's, as one part; its programs, as it named them
            ext, learned, named = External(f["kind"], f.get("what") or f["kind"], bool(f.get("write"))), None, f
        else:
            ext, learned, named = rules.outside(call.name, call.action, cmd, programs, call.input), programs, None
        files = file_access(call, snap, kept) if ext is None else None
        if files:
            ext = External("outside-files", call.name, files[0])
        if ext is None or handles_credentials(call):
            continue  # not outside; or a recording that would carry credentials, which no task ships
        if files:
            scopes = [("outside-files", frozenset(map(_tilde, files[1])))]
            rows.append((turn, in_task, call, ext, files[0], scopes, []))
            continue
        # The model's judgment; else the rules', where they settle it (and so never
        # asked the model); else what the call's kind suggests.
        settled = write_settled(call, ext, learned)
        write = (
            writes[call.id]
            if call.id in writes
            else settled
            if settled is not None
            else write_guess(call, ext, learned)
        )
        parts = written(call, ext, learned) if write else [part for part, _ in reached(call, ext, learned)]
        ran = sorted(named.get("programs") or []) if named else programs_of(call, programs)
        rows.append((turn, in_task, call, parts[0], write, [_scope(part, call) for part in parts], ran))
    changed: dict[str, list] = {}  # system -> the writes that changed it: (index, in_task, scope)
    for i, (_, in_task, call, _, write, scopes, _) in enumerate(rows):
        if write and not call.is_error:
            for scope in scopes:
                changed.setdefault(scope[0], []).append((i, in_task, scope))
    out = []
    for i, (turn, in_task, call, ext, write, scopes, ran) in enumerate(rows):
        withheld = ""
        if not write:
            mine = sorted(
                (w for scope in scopes for w in changed.get(scope[0], ()) if _overlap(w[2], scope)), key=lambda w: w[0]
            )
            after = next((w for w in mine if w[1] and w[0] < i), None)
            before = next((w for w in mine if not w[1] and w[0] > i), None)
            if after:
                withheld = f"after the task's own write to {_label(after[2])}"
            elif before:
                withheld = f"before a later write to {_label(before[2])} earlier in the session"
        out.append(
            CapturedCall(
                tool_id=call.id,
                turn=turn,
                in_task=in_task,
                kind=ext.kind,
                detail=ext.detail,
                write=write,
                state_dependent=withheld.startswith("after"),
                error=call.is_error,
                call=rules.redact((command_of(call) or rules.as_json(call.input))[:300]),
                result_chars=len(call.result or ""),
                withheld=withheld,
                programs=ran,
            )
        )
    return out


def start_reads(
    doc: Document, cand: Candidate, snap: Snapshot, openings: set[str], untracked: Callable[[str], bool]
) -> list[dict]:
    """The session's own reads of the files it found in a checkout that git lacks there (`start_files`: a gitignored
    handoff, AL-235), as a run's recordings hold them (`replay.task.recordings`), for what a reference lays in whole
    (`stand_ins.whole_of`) without a draft: the calls the draft takes, read by the rules alone, in the window
    `captured` plays a read back in, redacted as `freeze` keeps a recorded call."""
    span = doc.span(cand.agent_id, cand.first_request_id, cand.last_request_id, openings)
    calls = [(None, False, c) for c in span.before] + [(None, True, c) for c in span.task]
    by_id = {c.id: c for c in doc.calls}
    out = []
    for f in captured(calls, {}, {}, snap, None, untracked):
        if f.kind != "outside-files" or f.write or f.withheld or (call := by_id.get(f.tool_id)) is None:
            continue
        shell = call.action == "shell"
        raw = command_of(call) if shell else call.input if isinstance(call.input, str) else json.dumps(call.input)
        out.append(
            {
                "kind": f.kind,
                "error": call.is_error,
                "shell": shell,
                "input": rules.redact(raw),
                "output": rules.redact(call.result or ""),
            }
        )
    return out


def programs_of(call: Call, programs: dict[str, str] | None = None) -> list[str]:
    """The outside programs a shell call ran: each of its simple commands, its command substitutions' too, whose
    program the rules say reached outside the sandbox (`reach.NETWORK_BINARIES`, and `programs`, the
    organization's), not just this machine. What runs inside another program (`kubectl exec pod -- psql`) is that
    program's, not the sandbox's."""
    if call.action != "shell":
        return []
    cmd, known = command_of(call), {**(programs or {}), **reach.NETWORK_BINARIES}
    return sorted(
        {
            part.detail
            for text in (cmd, *reach.substitutions(cmd))
            for part, _ in reach.each(text, programs)
            if part.kind != "local" and part.detail in known
        }
    )


# --- the spec ---------------------------------------------------------------------------


def outside_files(snap: Snapshot, calls: list[Call], blobs=None) -> dict[str, str | None]:
    """The files the task wrote outside every checkout (a plan in a temp
    folder), by a Write, an Edit or a shell heredoc, as they ended: rebuilt
    from its own calls, on top of what the session had left there before it
    (the starting state's, when `blobs` can read it). None where the text
    can't be rebuilt. A file named like a credential is left out."""
    files = Files()
    if blobs:
        for path, blob in (snap.state.get("outside") or {}).items():
            files.content[path] = blobs.get(blob).decode("utf-8", "replace")
    for c in calls:
        files.see(c, snap.cwd)
    return {
        p: files.content.get(p)
        for p in sorted(files.touched)
        if p.startswith("/") and not snap.holding(p) and not rules.SECRET_NAME.search(p)
    }


def draft(
    doc: Document,
    cand: Candidate,
    snap: Snapshot,
    openings: set[str],
    present: Callable[[str, str], bool],
    classes: dict[str, dict],
    writes: dict[str, bool],
    programs: dict[str, str] | None = None,
    untracked: Callable[[str], bool] | None = None,
) -> TaskSpec:
    """The task's spec, from its session and its snapshot. `present` says
    whether a commit has a path; `classes` and `writes` are what
    classify-calls found about the session's calls, and `programs` the ones it
    named for the organization (`db.org_programs`). `untracked` says whether git
    lacks a file in a checkout at its start (`captured`)."""
    turns = doc.turns(openings)
    span = doc.span(cand.agent_id, cand.first_request_id, cand.last_request_id, openings)
    if cand.agent_id == "main":
        by_id = {t.request_id: t for t in turns}
        first, last = by_id[cand.first_request_id], by_id[cand.last_request_id]
        mine = turns[first.idx : last.idx + 1]
        text = first.user
        prefix = Prefix(
            cand.session_id,
            "main",
            cand.first_request_id,
            first.idx,
            sum(len(t.user) + len(t.agent) for t in turns[: first.idx]),
        )
        message, script = messages(doc, "main", turns, first.idx, last.idx)
        turn_of = lambda c: max(
            (t.idx for t in turns if t.ts is not None and c.ts is not None and t.ts <= c.ts), default=None
        )
        calls = [(turn_of(c), False, c) for c in span.before] + [(turn_of(c), True, c) for c in span.task]
        final = next((t.agent for t in reversed(mine) if t.agent.strip()), "")
    else:
        run = doc.run(cand.agent_id)
        text = run.brief
        prefix = Prefix(cand.session_id, cand.agent_id, None, 0, 0)
        message, script = messages(doc, cand.agent_id, turns, 0, 0)
        calls = [(None, True, c) for c in span.task]
        final = run.report
    task_calls = [c for _, in_task, c in calls if in_task]
    if cand.task_type in CODE_TYPES and snap.reference:
        reference = Reference("code", "snapshot", snap.reference)
    else:
        files = sorted({*(snap.ended or {}), *outside_files(snap, task_calls)})
        reference = Reference(
            "text", "raw", {"final_answer": rules.redact(final), "final_answer_chars": len(final), "files": files}
        )
    return TaskSpec(
        spec_version=SPEC_VERSION,
        task_type=cand.task_type,
        repo=snap.repo,
        source=Source(
            cand.session_id,
            cand.agent_id,
            cand.first_request_id,
            cand.last_request_id,
            cand.turns,
            cand.labels,
            snap.key,
        ),
        input=Input(message, [Issue(i.kind, rules.redact(i.detail)) for i in input_issues(text, snap, present)]),
        prefix=prefix,
        replay=script,
        captured_calls=captured(calls, classes, writes, snap, programs, untracked),
        reference=reference,
        provenance=Provenance("draft", f"draft v{DRAFT_VERSION}"),
    )
