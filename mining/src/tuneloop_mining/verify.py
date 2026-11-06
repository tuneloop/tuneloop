"""Verify, the mechanical half (docs/session-analytics.md, E7): checks that
need no model, on a task's latest spec version. Enterprise's `mine/verify.py`,
ported as its code stands since its own snapshot stage.

Each check passes or fails, and a failure has a severity:
  drop  the task can't be used as it stands
  fix   the fixer can repair it (`fix.py`), once the verifier has looked
  warn  the verifier should look at it
The verdict is drop if a drop check failed, else pending: the verifier
(`verify_agent.py`) decides, with every failure in front of it.

What the snapshot stage already settled is not checked again: the claim only
takes a task whose snapshot is ok, every checkout was placed or the task
dropped, the driver replayed the session's shell commands as well as its
edits, and a code task's reference is its own window run in its snapshot, so
it can't be already in the sandbox or hold earlier work. Enterprise's
approval and machinery regex on the first message was a prefilter, which is
not carried over: the verifier judges such a task.

Checks that read files (citations) take the starting tree from the task's own
sandbox; the rest read only the spec and the snapshot's row.
"""

from __future__ import annotations

import fnmatch
import re
import shlex
from collections import Counter
from dataclasses import asdict, dataclass, field
from typing import Protocol

from .session import Turn
from .snapshot import CODE_TYPES
from .spec import TaskSpec

VERSION = 2  # the checks' and the verifier's (`verify_agent.py`): a change to either judges unfrozen tasks again
# 2: the verifier names the task's test commands, and a passed task's are run once and frozen into it
N = 8  # words per shingle in the leakage scan


@dataclass
class Check:
    name: str
    ok: bool
    severity: str  # what a failure means: drop | fix | warn
    detail: str
    data: dict = field(default_factory=dict)


@dataclass
class Facts:
    """What the checks read besides the spec."""

    turns: list[Turn]  # the session's main-thread turns
    summary: dict  # the snapshot's: its start, the files it left uncertain, divergences
    checkouts: list[str]  # every checkout in the sandbox, the task's own first
    outside: list[str]  # files the session wrote outside every checkout before the task
    starting_files: dict[str, str]  # the files the session had changed by the task's start, as they stood
    patch: str  # a code reference's patch


class Files(Protocol):
    """The starting tree, where citations are looked up (the task's sandbox)."""

    def text(self, path: str) -> str | None:
        """A file's text; None when there is no such file."""

    def listing(self, root: str) -> list[str]:
        """Every file in a checkout, relative to it: tracked, and untracked but not ignored."""


class SandboxFiles:
    """The starting tree, read from the task's own sandbox."""

    MAX = 2_000_000

    def __init__(self, box):
        self.box, self._texts, self._lists = box, {}, {}

    def text(self, path: str) -> str | None:
        if path not in self._texts:
            q = shlex.quote(path)
            r = self.box.exec(f"test -f {q} && head -c {self.MAX} -- {q}", timeout=60)
            self._texts[path] = r.stdout if r.code == 0 else None
        return self._texts[path]

    def listing(self, root: str) -> list[str]:
        if root not in self._lists:
            r = self.box.exec(f"git -C {shlex.quote(root)} ls-files -co --exclude-standard", timeout=120)
            self._lists[root] = r.stdout.splitlines() if r.code == 0 else []
        return self._lists[root]


def verdict(checks: list[Check]) -> str:
    return "drop" if any(not c.ok and c.severity == "drop" for c in checks) else "pending"


def needs_files(spec: TaskSpec) -> bool:
    return spec.reference.kind in ("claims", "review")


def checks(spec: TaskSpec, facts: Facts) -> list[Check]:
    """Every check but the citations', which need the starting tree."""
    out = [_start(facts), _starting_state(facts), _input(spec)]
    if spec.task_type in CODE_TYPES:
        out += _code(spec, facts)
    else:
        out += _text(spec)
    out += [_leakage(spec, facts), _outside_writes(spec)]
    return out


def citation_checks(spec: TaskSpec, files: Files, facts: Facts) -> list[Check]:
    data = spec.reference.data
    if spec.reference.kind == "claims":
        return [citations(data.get("claims") or [], files, facts.checkouts, facts.outside, len(facts.turns))]
    if spec.reference.kind == "review":
        located = [f for f in data.get("findings") or [] if f.get("location")]
        return [
            citations(
                [{"claim": f["finding"], "citations": [f["location"]], "central": True} for f in located],
                files,
                facts.checkouts,
                facts.outside,
                len(facts.turns),
                name="finding_locations_resolve",
            )
        ]
    return []


# --- the starting state ------------------------------------------------------------------


def _start(facts: Facts) -> Check:
    """Work the developer left uncommitted before the session is not in the
    sandbox: the session started from its commit."""
    start = facts.summary.get("start") or {}
    dirty, guessed = start.get("dirty") or [], bool(start.get("guessed"))
    why = (
        [f"the session started with {len(dirty)} uncommitted files, which the sandbox lacks: {dirty[:5]}"]
        if dirty
        else []
    ) + (["its start commit was guessed from where the session ran"] if guessed else [])
    return Check(
        "start_clean",
        not why,
        "warn",
        "; ".join(why) or "it started from a clean, known commit",
        {"dirty": dirty[:50], "guessed": guessed},
    )


def _starting_state(facts: Facts) -> Check:
    """What the snapshot left uncertain: files it could not confirm, which the
    task never touches (its gate dropped the task when it touches one)."""
    uncertain = facts.summary.get("uncertain_files") or []
    return Check(
        "starting_state_confirmed",
        not uncertain,
        "warn",
        f"{len(uncertain)} files of the starting tree may differ from the developer's, none of which the task "
        f"touches: {uncertain[:5]}"
        if uncertain
        else "every file the session showed matches the snapshot",
        {"uncertain": uncertain[:50], "diverged": facts.summary.get("diverged")},
    )


def _input(spec: TaskSpec) -> Check:
    kinds = Counter(i.kind for i in spec.input.issues)
    return Check(
        "input_issues",
        not kinds,
        "warn",
        ", ".join(f"{k} {n}" for k, n in kinds.most_common()) or "none",
        {"issues": [asdict(i) for i in spec.input.issues]},
    )


# --- references --------------------------------------------------------------------------


def _code(spec: TaskSpec, facts: Facts) -> list[Check]:
    """A code task's reference is what its own calls changed when its snapshot
    ran them: no change, no task, however the change would have been made."""
    ref = spec.reference
    has = ref.kind == "code" and bool(facts.patch.strip())
    out = [
        Check(
            "reference_has_patch",
            has,
            "drop",
            f"{len(ref.data.get('files') or [])} files changed"
            if has
            else "the task's own calls changed nothing in its checkout",
        )
    ]
    if has:
        missing = ref.data.get("files_without_evidence") or []
        kept = (ref.data.get("evidence") or {}).get("kept")
        out.append(
            Check(
                "reference_landed",
                not missing,
                "warn",
                f"{kept} of its changed lines are in a commit"
                + (f"; no commit holds {missing[:5]}" if missing else ""),
                {"files_without_evidence": missing},
            )
        )
    return out


_PROBLEM_SEVERITY = {
    "rejected": "drop",
    "superseded": "drop",
    "not_a_task": "drop",
    "underspecified": "fix",
    "needs_unavailable": "fix",
    "other": "warn",
}
_RANK = {"drop": 0, "fix": 1, "warn": 2}


def _text(spec: TaskSpec) -> list[Check]:
    data = spec.reference.data
    problems = data.get("problems") or []
    sev = min((_PROBLEM_SEVERITY.get(p.get("kind"), "warn") for p in problems), key=_RANK.get, default="warn")
    out = [
        Check(
            "curation_found_no_problems",
            not problems,
            sev,
            "; ".join(f"{p.get('kind')} (turn {p.get('turn')}): {p.get('detail')}" for p in problems)[:600] or "none",
            {"problems": problems},
        ),
        Check(
            "reference_nonempty",
            bool((data.get("document") or "").strip()),
            "drop",
            "the reference has a document"
            if (data.get("document") or "").strip()
            else "the reference document is empty",
        ),
    ]
    if spec.reference.kind == "claims":
        claims = data.get("claims") or []
        central = [c for c in claims if c.get("central")]
        out.append(Check("has_central_claims", bool(central), "fix", f"{len(central)} central of {len(claims)} claims"))
    return out


# --- citations ---------------------------------------------------------------------------

NOT_A_PATH = "not a file path or turn"
_TURN = re.compile(r"^turns?\s+(\d+)(?:\s*[-–]\s*(\d+))?$", re.I)
_CITE = re.compile(r"^(?P<path>[^\s:()—,;]+)(?::~?(?P<lines>L?\d+(?:\s*[-–,]\s*L?\d+)*))?(?P<rest>.*)$", re.S)
_IDENT = re.compile(r"[A-Za-z_][\w.]*[A-Za-z_\d]")
_PATHLIKE = re.compile(r"^[`'\"]?(?:[/~]?[\w.*-]+/[\w./*-]*|[\w*-]+\.[A-Za-z]\w{0,6}\b)")


def citations(
    claims: list[dict],
    files: Files,
    checkouts: list[str],
    outside: list[str],
    n_turns: int,
    name: str = "citations_resolve",
) -> Check:
    """Each claim's citations, looked up in the starting tree: fix when more
    than half fail or a central claim has none that resolves, else warn."""
    total, bad, central_lost, loose = 0, [], [], []
    for c in claims:
        cites = c.get("citations") or []
        why = [_cite(x, files, checkouts, outside, n_turns) for x in cites]
        loose += [x for x, w in zip(cites, why) if w == NOT_A_PATH]
        checked = [(x, w) for x, w in zip(cites, why) if w != NOT_A_PATH]
        total += len(checked)
        bad += [{"citation": x, "why": w} for x, w in checked if w]
        if c.get("central") and checked and all(w for _, w in checked):
            central_lost.append(c.get("claim"))
    share = len(bad) / total if total else 0.0
    return Check(
        name,
        not bad,
        "fix" if share > 0.5 or central_lost else "warn",
        f"{len(bad)} of {total} do not resolve in the sandbox"
        + (f"; {len(central_lost)} central claims have none that do" if central_lost else "")
        + (f"; {len(loose)} name no file and were not checked" if loose else ""),
        {"unresolved": bad[:12], "central_without_evidence": central_lost[:5], "not_checked": loose[:8]},
    )


def _cite(cite: str, files: Files, checkouts: list[str], outside: list[str], n_turns: int) -> str | None:
    """None when a citation resolves, else why not. Citations come as `path`,
    `path:10-20`, `path:symbol`, or freer forms (`path — fn and the hint`,
    `path:203 (readMcp)`, several joined by `;` or ` / `, a leading
    `commit abc123 —`): each path must exist, any line range must fit, and when
    symbols are named at least one must be in the file."""
    c = re.sub(r"^commit [0-9a-f]{6,40}\s*[—:-]?\s*", "", cite.strip().strip("`"))
    parts: list[str] = []
    for p in re.split(r"\s*;\s*|\s+/\s+|,\s+", c):  # a piece that doesn't start with a path belongs to the last one
        if parts and not _PATHLIKE.match(p):
            parts[-1] += " " + p
        elif p.strip():
            parts.append(p)
    if not any(_PATHLIKE.match(p) for p in parts):
        m = _TURN.match(c)
        if not m:
            return NOT_A_PATH
        return None if int(m.group(2) or m.group(1)) < n_turns else f"turn {m.group(1)} is past the session's end"
    for part in parts:
        if _PATHLIKE.match(part) and (why := _cite_one(part, files, checkouts, outside)):
            return why
    return None


def _cite_one(c: str, files: Files, checkouts: list[str], outside: list[str]) -> str | None:
    m = _CITE.match(c)
    path = m.group("path").strip("`'\"") if m else ""
    if not path:
        return NOT_A_PATH
    lines, rest = m.group("lines"), m.group("rest")
    if not lines:  # a line hint later on: "(~L362)"
        later = re.search(r"~?L(\d+)(?:\s*[-–]\s*L?(\d+))?", rest)
        lines = later.group(0).lstrip("~") if later else None
    explicit = re.match(r"^:(\w[\w.]*)", rest)  # path:symbol
    symbols = (
        [explicit.group(1)] if explicit else [w for w in _IDENT.findall(re.sub(r"~?L\d+", " ", rest)) if _code_name(w)]
    )
    if path.startswith("/"):
        if path.rstrip("/") in outside:
            return None  # a file the session wrote outside every checkout
        owners = sorted((r for r in checkouts if path.startswith(r.rstrip("/") + "/")), key=len, reverse=True)
        targets = [(owners[0], path[len(owners[0].rstrip("/")) + 1 :].rstrip("/"))] if owners else []
    else:
        rel = path.removeprefix("./").rstrip("/")
        targets = [(r, rel) for r in checkouts]
    for root, rel in targets:
        full = f"{root.rstrip('/')}/{rel}"
        content = files.text(full)
        if content is None:  # a glob, a bare name or a partial path: wherever the checkout has it
            known = files.listing(root)
            if any(ch in rel for ch in "*?["):
                if any(fnmatch.fnmatch(p, rel) for p in known):
                    return None
                continue
            hit = next((p for p in known if p.endswith("/" + rel)), None)
            if hit is None:
                if any(p.startswith(rel + "/") for p in known):
                    return None  # a folder
                continue
            rel, content = hit, files.text(f"{root.rstrip('/')}/{hit}")
            if content is None:
                return None
        if lines:
            hi, n = max(int(x) for x in re.findall(r"\d+", lines)), content.count("\n") + 1
            if hi > n:
                return f"line {hi} is past the end of {rel} ({n} lines)"
        if symbols and not any(sym in content for sym in symbols):
            return f"none of {', '.join(symbols[:4])} is in {rel}"
        return None
    return f"{path} is in no checkout" if "/" in path or "." in path else NOT_A_PATH


def _code_name(word: str) -> bool:
    """A word in a free-form citation that names code (readMcp, read_mcp,
    Reader), not prose (fixtures, suites) or a file name (scope.test.ts)."""
    if re.search(r"\.[A-Za-z]{1,5}$", word):
        return False
    return bool(re.search(r"[a-z][A-Z]", word) or "_" in word.strip("_") or (word[0].isupper() and word[1:].islower()))


# --- leakage -----------------------------------------------------------------------------


def _grams(text: str) -> set[tuple[str, ...]]:
    words = re.findall(r"[a-z0-9_]+", text.lower())
    return {tuple(words[i : i + N]) for i in range(len(words) - N + 1)}


def _reference_text(spec: TaskSpec, patch: str) -> str:
    if spec.reference.kind == "code":
        return "\n".join(ln[1:] for ln in patch.splitlines() if ln.startswith("+") and not ln.startswith("+++"))
    data = spec.reference.data
    return "\n".join(
        [
            data.get("document") or "",
            *(c.get("claim", "") for c in data.get("claims") or []),
            *(f.get("finding", "") for f in data.get("findings") or []),
        ]
    )


def _leakage(spec: TaskSpec, facts: Facts) -> Check:
    """How much of the reference is already in front of the replaying agent or
    the simulated user: the share of its 8-word shingles in each source."""
    ref = _grams(_reference_text(spec, facts.patch))
    if len(ref) < 5:
        return Check("no_leakage", True, "warn", "the reference is too short to scan")
    main = spec.source.agent_id == "main"
    lo = next((t.idx for t in facts.turns if t.request_id == spec.source.first_request_id), 0) if main else 0
    prior = facts.turns[:lo] if main else []
    sources = {
        "prior_agent": " ".join(t.agent for t in prior),
        "prior_user": " ".join(t.user for t in prior),
        "replay_user": " ".join(m.user for m in spec.replay),
        "replay_context": " ".join(m.replying_to or "" for m in spec.replay),
        "starting_files": " ".join(facts.starting_files.values()) if spec.reference.kind != "code" else "",
        "input": spec.input.text,  # the developer's own words: reported, never failed on
    }
    share = {k: round(len(ref & _grams(v)) / len(ref), 2) for k, v in sources.items() if v}
    serious = {k: v for k, v in share.items() if v >= 0.5 and k in ("prior_agent", "replay_user", "starting_files")}
    noted = {k: v for k, v in share.items() if k != "input" and v >= 0.15}
    detail = ", ".join(f"{k} {v:.0%}" for k, v in sorted(share.items(), key=lambda kv: -kv[1]) if v >= 0.05) or "none"
    return Check(
        "no_leakage",
        not noted,
        "fix" if serious else "warn",
        f"share of the reference already in: {detail}",
        {"share": share, "reference_shingles": len(ref)},
    )


def _outside_writes(spec: TaskSpec) -> Check:
    writes = [c for c in spec.captured_calls if c.in_task and c.write]
    kinds = Counter(c.kind for c in writes)
    return Check(
        "no_outside_writes_in_task",
        not writes,
        "warn",
        f"{len(writes)} calls in the task change outside systems ("
        + ", ".join(f"{k} {n}" for k, n in kinds.most_common())
        + "): a replay refuses them, "
        "or the span should end before them"
        if writes
        else "none",
        {"calls": [{"turn": c.turn, "kind": c.kind, "detail": c.detail} for c in writes[:10]]},
    )
