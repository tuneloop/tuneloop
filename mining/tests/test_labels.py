"""`router labels` as the mining service reads it (`labels.py`): the router's tests print the same fixture
(crates/cli/src/labels.rs), so a change to what it prints fails on one side or the other."""

import json
from pathlib import Path

import pytest

from tuneloop_mining import labels

FIXTURE = Path(__file__).parent / "fixtures" / "router_labels.json"


def test_the_routers_answer_reads_as_the_fixture_says():
    answer = labels.Answer.parse(FIXTURE.read_text())
    assert answer.spent_usd == 0.25
    assert answer.routes == {}, "routes are printed only when drafts are asked for"


def test_routes_read_by_session_turn_and_draft():
    routes = {"s1": {"r1": {"d1": ["m1"], "d2": ["m2"]}}}
    out = json.dumps({**json.loads(FIXTURE.read_text()), "routes": routes})
    assert labels.Answer.parse(out).routes == routes


def test_a_refusal_from_the_router_is_one():
    with pytest.raises(labels.Refused, match="no classifier"):
        labels.Answer.parse('{"refused": "the organization publishes no classifier"}')
