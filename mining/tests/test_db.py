"""The schema fixture the Postgres tests share: TUNELOOP_TEST_DATABASE_URL, a
throwaway schema per test with the gateway's migrations applied."""

import os
import uuid
from pathlib import Path

import psycopg
import pytest

URL = os.environ.get("TUNELOOP_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="TUNELOOP_TEST_DATABASE_URL is not set")
MIGRATIONS = sorted((Path(__file__).parents[2] / "migrations").glob("*.sql"))


@pytest.fixture
def conn():
    schema = f"mining_{uuid.uuid4().hex[:8]}"
    with psycopg.connect(URL, autocommit=True) as admin:
        admin.execute(f"create schema {schema}")
        try:
            with psycopg.connect(URL, autocommit=True, options=f"-c search_path={schema}") as c:
                for m in MIGRATIONS:
                    c.execute(m.read_text())
                yield c
        finally:
            admin.execute(f"drop schema {schema} cascade")


def seed(c, org="o1", cap=4):
    """The organization's sandbox setup."""
    c.execute(
        "insert into org_sandbox (org_id, provider, max_sandboxes, updated_by) values (%s, 'docker', %s, 'u')",
        (org, cap),
    )
