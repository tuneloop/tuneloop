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


def test_provenance_is_not_content():
    a, b = spec(), spec(provenance=Provenance("curated", "curate v1", "bedrock/claude-opus-5-5"))
    assert a.content_hash() == b.content_hash()
    assert a.content_hash() != spec(task_type="coding:review").content_hash()
