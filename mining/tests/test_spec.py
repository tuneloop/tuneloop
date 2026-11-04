import pytest

from tuneloop_mining.spec import (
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
    load_spec,
)


def spec(**over) -> TaskSpec:
    base = dict(
        spec_version=SPEC_VERSION,
        task_type="coding:explore",
        repo="acme/router",
        source=Source("s1", "main", "r2", "r3", 2, {"task_type": "coding:explore"}, "snap1"),
        input=Input("how does auth work?", [Issue("url", "https://x.io")]),
        prefix=Prefix("s1", "main", "r2", 1, 40),
        replay=[ReplayMessage("r3", "and the keys?", "Auth is ...", [])],
        captured_calls=[CapturedCall("c1", 1, True, "github", "gh", False, False, False, "gh pr view 3", 120, "")],
        reference=Reference("text", "raw", {"final_answer": "Auth is ..."}),
        provenance=Provenance("draft", "draft v1"),
    )
    return TaskSpec(**{**base, **over})


def test_a_spec_comes_back_from_its_json_whole():
    s = spec()
    assert load_spec(s.to_dict()) == s


def test_a_missing_or_unknown_field_fails_where_it_is_read():
    d = spec().to_dict()
    del d["input"]["issues"]
    with pytest.raises(ValueError, match="missing field issues"):
        load_spec(d)
    d = spec().to_dict()
    d["prefix"]["extra"] = 1
    with pytest.raises(ValueError, match="unknown fields"):
        load_spec(d)
    with pytest.raises(ValueError, match="spec_version"):
        load_spec({**spec().to_dict(), "spec_version": SPEC_VERSION + 1})


def test_provenance_is_not_content():
    a, b = spec(), spec(provenance=Provenance("curated", "curate v1", "bedrock/claude-opus-5-5"))
    assert a.content_hash() == b.content_hash()
    assert a.content_hash() != spec(task_type="coding:review").content_hash()
