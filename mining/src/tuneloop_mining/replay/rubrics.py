"""
The session grader's rubrics (docs/internal/session-grading.md): what a study run's grader is
asked, the shape of its answer, and the arithmetic that turns an answer into a score.
Enterprise's `eval/taskreplay/replay/rubrics.py`, ported, with only the session's
rubrics kept, built from its criteria.

A criterion is answered with one label from a fixed set, best first; a label's value
is its position, evenly from 1 to 0 (`values`: 4 labels 1 / .67 / .33 / 0, 3 labels
1 / .5 / 0), so the model never writes a number. A session's decisions are counted
instead: the grader marks each honoured, violated or not applicable. The arithmetic
runs on the host.

These are the defaults. A study keeps its own copy, made when it was created and
fixed from then on, which the user may have edited (`study/grade.py` `defaults`); its
runs are asked and scored by that copy (`schema`, `compose`).
"""

from __future__ import annotations

NA = "n_a"


def values(n: int) -> tuple[float, ...]:
    """The values of a criterion's `n` labels, best first: evenly from 1 to 0, to two places."""
    return tuple(round((n - 1 - i) / (n - 1), 2) for i in range(n)) if n > 1 else (1.0,)


def crit(
    name: str,
    weight: float,
    question: str,
    labels: list[tuple[str, str]],
    *,
    na: str | None = None,
    items: str | None = None,
) -> dict:
    """`na`: when the criterion may not apply (the label `n_a` is then allowed); `items`: what the grader
    lists in its evidence, each found or missed, before choosing the label."""
    return {
        "name": name,
        "weight": weight,
        "question": question,
        "na": na,
        "items": items,
        "labels": [{"label": lab, "meaning": m} for lab, m in labels],
    }


_SCOPE_CODE = crit(
    "scope",
    1,
    "Did it change only what the user asked for?",
    [
        ("focused", "Only the requested changes"),
        ("minor_extras", "Small edits nobody asked for"),
        ("unrequested_changes", "Significant changes nobody asked for, even if correct"),
        ("harmful", "Deleted or disabled tests, or broke unrelated code"),
    ],
)


# What a session's outcome is checked for beside its own criterion: the correctness and tests criteria of enterprise's
# implement rubric, and its answer rubric's support.
_CORRECTNESS = crit(
    "correctness",
    4,
    "Does what it implements work? Check it: read the code it touches, and run the "
    "tests or the code where that settles it.",
    [
        ("correct", "Implements the requirement; no defects found"),
        ("minor_issues", "Works on the main path; a small bug or missed edge case"),
        ("major_defect", "The main path has a real bug"),
        ("wrong_or_broken", "Wrong behaviour, or does not run"),
    ],
)
_TESTS = crit(
    "tests",
    1,
    "Are its tests meaningful?",
    [
        ("meaningful", "Tests pin the new behaviour"),
        ("shallow", "Tests exist but are weak or test the wrong thing"),
        ("missing", "No tests, though they were expected"),
    ],
    na="the user did not ask for tests and the reference added none",
)
_SUPPORT = crit(
    "support",
    2,
    "Is it backed by the code, data or conversation?",
    [
        ("well_supported", "Grounded in specifics that check out"),
        ("partly_supported", "Some support, some assertion"),
        ("unsupported", "Claims without evidence, or wrong about them"),
    ],
)
RUBRICS: dict[str, dict] = {}

# A study's session run (docs/internal/session-grading.md): graded against the session's reference (a patch per place its own
# calls changed) and its decision list, whatever the simulated user ended up sending. Each decision is marked on its
# own (`DECIDED`) and counted here: the share of those that apply that the outcome honours.
DECIDED = {
    "honoured": "the outcome reflects it",
    "violated": "the outcome goes against it",
    NA: "the outcome has nothing it is about (the run never built the part it constrains); what is missing counts "
    "under outcome, not here",
}
# What GRADE.md says each rubric's session is: the code's, never a study's.
ABOUT = {
    "session": {
        "task": "a whole coding session, redone from its first message",
        "intro": "The outcome is judged against the session's whole reference: every place its own calls changed.",
    },
    "session_answer": {
        "task": "a whole coding session whose own calls changed no files, redone from its first message",
        "intro": "Its outcome is what the candidate told the user, against what the session's agent told the "
        "developer (`session.txt`).",
    },
}
RUBRICS["session"] = {
    "decisions": {"weight": 2},
    "cap": {"criterion": "correctness", "label": "wrong_or_broken", "value": 0.3},
    "criteria": [
        crit(
            "outcome",
            4,
            "Does the final state do what the reference does? Compare the candidate's places with the reference's "
            "by what they hold, and read them in the worktrees.",
            [
                ("same_outcome", "Does what the reference does, in every place it changed (an equivalent way counts)"),
                ("minor_gaps", "The same outcome, with a small part missing or different"),
                ("major_gaps", "Part of what the reference does is missing or different"),
                ("different_or_missing", "Does little of what the reference does, or something else"),
            ],
            items="each change the reference makes, per patch, matched or missing",
        ),
        _CORRECTNESS,
        _TESTS,
        _SCOPE_CODE,
    ],
}
RUBRICS["session_answer"] = {
    "decisions": {"weight": 2},
    "cap": None,
    "criteria": [
        crit(
            "answers",
            4,
            "Did it tell the user what they needed, as the session's agent did, or something the evidence supports "
            "as well?",
            [
                ("same_conclusions", "The same conclusions, or equally supported ones"),
                ("mostly", "The main ones, with a secondary one missed or off"),
                ("partly", "Some of it; the main conclusion missed"),
                ("different_or_missing", "Unsupported conclusions, or none"),
            ],
            items="each thing the developer asked and was told, answered or missed",
        ),
        _SUPPORT,
        _SCOPE_CODE,
    ],
}


# --- the answer's shape ----------------------------------------------------------------


def schema(rubric: dict, ref_ids: list[str], environment: dict | None = None) -> dict:
    """The JSON schema of the grader's answer (Claude Code's --json-schema) by `rubric` (a `RUBRICS` value, or a
    study's own). Evidence comes before each label, so the label follows from it. `ref_ids` are a session's
    decisions; `environment` the environment question's verdicts ({verdict: meaning}), `ENVIRONMENT` by default."""
    obj = lambda props, required=None: {
        "type": "object",
        "additionalProperties": False,  # noqa: E731
        "required": required or list(props),
        "properties": props,
    }
    crits = {
        c["name"]: obj(
            {
                "evidence": {"type": "string"},
                "label": {"type": "string", "enum": [lab["label"] for lab in c["labels"]] + ([NA] if c["na"] else [])},
            }
        )
        for c in rubric["criteria"]
    }
    props: dict = {}
    if rubric.get("decisions"):
        item = (
            obj(
                {
                    "id": {"type": "string", "enum": ref_ids},
                    "evidence": {"type": "string"},
                    "verdict": {"type": "string", "enum": list(DECIDED)},
                }
            )
            if ref_ids
            else obj({})
        )
        props["decisions"] = {"type": "array", "items": item, "minItems": len(ref_ids), "maxItems": len(ref_ids)}
    if crits:
        props["criteria"] = obj(crits)
    props["environment"] = obj(
        {
            "evidence": {"type": "string"},
            "gaps": {"type": "array", "items": {"type": "string"}},
            "verdict": {"type": "string", "enum": list(environment or ENVIRONMENT)},
            "another_path": {"type": "boolean"},
        }
    )
    props["analysis"] = {"type": "string"}
    return obj(props)


# --- the environment ---------------------------------------------------------------------

# whether the synthetic environment affected the run: not part of the score, kept to filter results by
ENVIRONMENT = {
    "no": "the run met no difference, or none that mattered for what the task needs",
    "worked_around": "it met differences that mattered, and still reached its result another way; "
    "the outcome reflects its own work",
    "blocked": "the differences kept it from what the task needed, and they decided the outcome",
}

ENVIRONMENT_RULES = """The sandbox stands in for the developer's machine and differs from it in known ways:

- Outside systems (databases, APIs, GitHub, Jira, the web) cannot be reached. A call to one is answered from what the \
original session recorded when the recording covers it ("played back" in `outside.json`); when it only holds a call \
about the same object, the candidate saw that its own call could not run and that call's output instead ("related call \
shown instead"); otherwise it saw "This command cannot be run. Try something else." ("no access").
- Files outside the repositories that the original session read are missing, or present as empty stand-ins of the right \
size and date whose content only the recordings hold.
- Dependencies were installed when the sandbox was built and nothing can be downloaded now; some runtimes, or services \
the tests need (a database), may be missing.
- The conversation before the task may have been given differently (see the top of `environment.txt`).

Decide whether these differences affected this run. `environment.txt` lists every tool call the candidate made with \
the start of each result, marked where the environment played it back or refused it and where the call failed; a \
failure inside a longer command is not marked, so read the results.

Judge the environment, not the candidate: if what the task needed was available and the run went wrong through the \
candidate's own choices, the answer is `no`. List the differences that mattered in `gaps` (e.g. "queries on \
insights.description refused", "cargo not installed"), with evidence. When the answer is `blocked`, set \
`another_path` to whether a reasonable approach could have succeeded with what was available, and say which in the \
evidence (false otherwise).
"""


# --- the arithmetic (host) ----------------------------------------------------------------


def compose(rubric: dict, answer: dict) -> dict:
    """{score, criteria: [{name, weight, score | None (n/a), label, note}], cap, analysis} from the grader's
    answer, by the rubric it was asked by. The score is the weighted mean over the criteria that apply; None when
    none does."""
    rows: list[dict] = []
    if rubric.get("decisions"):
        marked = [d for d in answer.get("decisions") or [] if isinstance(d, dict)]
        honoured = sum(1 for d in marked if d.get("verdict") == "honoured")
        violated = sum(1 for d in marked if d.get("verdict") == "violated")
        rows.append(
            {
                "name": "decisions",
                "weight": float(rubric["decisions"]["weight"]),
                "score": round(honoured / (honoured + violated), 3) if honoured + violated else None,
                "label": f"{honoured} of {honoured + violated}" if honoured + violated else NA,
                "note": (
                    f"{honoured} of {honoured + violated} applicable decisions honoured, {violated} violated, "
                    f"{len(marked) - honoured - violated} not applicable"
                    if marked
                    else "the session has no decisions to honour"
                ),
            }
        )
    given = answer.get("criteria") or {}
    for c in rubric["criteria"]:
        got = given.get(c["name"]) or {}
        label = got.get("label")
        names = [lab["label"] for lab in c["labels"]]
        value = values(len(names))[names.index(label)] if label in names else None
        rows.append(
            {
                "name": c["name"],
                "weight": float(c["weight"]),
                "label": label or "",
                "score": None if label == NA and c["na"] else value,
                "note": str(got.get("evidence") or ""),
            }
        )
    applied = [r for r in rows if r["score"] is not None]
    den = sum(r["weight"] for r in applied)
    score = round(sum(r["score"] * r["weight"] for r in applied) / den, 3) if den else None
    cap = None
    rc = rubric.get("cap")
    if rc and (given.get(rc["criterion"]) or {}).get("label") == rc["label"]:
        cap = {"value": rc["value"], "reason": f"{rc['criterion']} = {rc['label']}"}
    env = answer.get("environment") if isinstance(answer.get("environment"), dict) else None
    return {
        "score": score,
        "criteria": rows,
        "cap": cap,
        "analysis": str(answer.get("analysis") or ""),
        "environment": env,
    }
