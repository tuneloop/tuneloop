"""Tests marked `slow` run only when asked for: `pytest --slow`. CI runs them
nightly (`.github/workflows/nightly.yml`), so a pull request does not wait on
them."""

import pytest


def pytest_addoption(parser):
    parser.addoption("--slow", action="store_true", help="also run the tests marked slow")


def pytest_collection_modifyitems(config, items):
    if config.getoption("--slow"):
        return
    skip = pytest.mark.skip(reason="slow: run with --slow")
    for item in items:
        if "slow" in item.keywords:
            item.add_marker(skip)
