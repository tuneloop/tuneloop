"""Enterprise's checks and credential rules, as its `mine/test_snapshot.py` pins them."""

import json

from tuneloop_mining import reach, rules
from tuneloop_mining.reach import External

FAKE_KEY = "sk-ant-" + "a1B2c3D4e5F6g7H8i9J0kLmN"  # a made-up key shape, built so no scanner takes this file for one


def test_tests_types_lint_and_builds_are_checks():
    for cmd in (
        "npx vitest run 2>&1 | tail -25 && npm run typecheck 2>&1 | tail -15",
        'source "$HOME/.cargo/env" && cargo clippy --workspace --all-targets 2>&1 | tail -30',
        "cd crates/core && cargo test -p tuneloop-core 2>&1 | grep -E 'test result|FAILED'",
        "pnpm run build:web && git status --short",
        "uv run pytest -q tests/ > /tmp/out.txt",
    ):
        assert rules.only_checks(cmd), cmd


def test_anything_that_writes_or_runs_other_code_is_not():
    for cmd in (
        "cargo fmt",
        "npx eslint --fix src",
        "npx vitest run -u",
        "cargo test > results.txt",
        "sed -i '' 's/a/b/' x.rs && cargo test",
        "python3 scripts/gen.py && cargo build",
        "ls src",
        "git checkout -- x.rs && cargo test",
        "npx tsx src/cli.ts analyze",
    ):
        assert not rules.only_checks(cmd), cmd


def test_a_check_behind_an_assignment_a_runners_flags_or_a_package_managers_is_a_check():
    """AL-282: what only sets up the run (env assignments, a runner's flags, the package manager's own flags before
    the script, a toolchain override) is passed over to the program it runs."""
    for cmd in (
        "uv run -q pytest tests/test_rules.py",
        "uv run --frozen pytest -q -rs",
        "uv run --with pytest-xdist pytest -n 4",
        "TUNELOOP_TEST_DATABASE_URL=postgres://localhost/t uv run pytest -q",
        "env FOO=1 pytest",
        "pnpm build",
        "pnpm lint",
        "pnpm typecheck",
        "yarn build",
        "bun test:unit",
        "pnpm -C control-plane test",
        "pnpm --filter server test",
        "pnpm --dir=web build",
        "pnpm -C control-plane exec vitest run",
        "npm --prefix web run build",
        "cargo +nightly test",
        "npx --yes vitest run",
        "npx vite build",
        "next build",
        "cd control-plane && pnpm build 2>&1 | tail -20",
    ):
        assert rules.only_checks(cmd), cmd


def test_what_a_wrapper_hid_is_judged_as_itself():
    """AL-282: passing over a wrapper never makes a command a check or a read that isn't one. A flag the rules don't
    know leaves the rest a command, and a script that fixes or updates is no check."""
    for cmd in (
        "env FOO=1 rm -rf dist",  # was a read: `env` is
        "FOO=$(python3 gen.py) pytest",  # the assignment runs code
        "uv run --with pytest python3 gen.py",  # --with takes the next word
        "uv run --index-url https://example.com/simple pytest",  # a flag the rules don't know
        "pnpm lint:fix",
        "pnpm run lint:fix",
        "yarn test:update",
        "pnpm install",
        "pnpm dev",
        "npm lint",  # npm runs a bare script only for its own commands
    ):
        assert not rules.only_checks(cmd), cmd
    assert rules.may_write("env FOO=1 rm -rf dist")
    assert not rules.may_write("GIT_PAGER=cat git log -5"), "a read behind an assignment is a read"


def test_a_formatter_with_check_is_a_check_and_without_it_writes():
    assert rules.only_checks('cargo fmt --all -- --check 2>&1 | head -5; echo "fmt: $?"')
    assert not rules.only_checks("cargo fmt --all && cargo clippy --all-targets")


def test_checks_in_a_line_that_also_writes_become_true():
    assert (
        rules.without_checks("chmod +x s.sh && cargo build --release 2>&1 | tail -3 && echo done")
        == "chmod +x s.sh && true | tail -3 && echo done"
    )
    assert (
        rules.without_checks("cargo fmt --all && cargo clippy --all-targets 2>&1 | head")
        == "cargo fmt --all && true | head"
    )


def test_credential_stores_and_files_named_like_keys_are_read_as_secrets():
    assert rules.reads_secrets("cat ~/.aws/credentials")
    assert rules.reads_secrets("gh auth token")
    assert rules.reads_secrets("{}", "/r/.env")
    assert rules.reads_secrets("{}", "/Users/b/.ssh/config"), "a file tool's read of a credential store"
    assert rules.reads_secrets("{}", "/home/b/.kube/config")
    assert not rules.reads_secrets("{}", "/Users/b/.claude/CLAUDE.md")
    assert not rules.reads_secrets("source .env && psql -c 'select 1'")


def test_a_key_like_string_is_redacted_wherever_it_is():
    step = {"command": f"echo {FAKE_KEY}", "nested": [{"text": FAKE_KEY}]}
    out = rules.redact(step)
    assert FAKE_KEY not in json.dumps(out)
    assert "sk--REDACTED" in out["command"]


def test_gitlab_stripe_jwt_and_url_passwords_are_redacted_without_touching_plain_urls():
    glpat = "glpat-" + "AbCdEf0123456789_-xy"
    stripe = "sk_live_" + "1234567890abcdefghij"
    jwt = (
        "eyJhbGciOiJIUzI1NiJ9"
        + "."
        + "eyJzdWIiOiIxMjM0NTY3ODkwIn0"
        + "."
        + "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
    )
    db_url = "postgres://router:s3cr3tPass@db.internal:5432/router"
    for secret in (glpat, stripe, jwt):
        redacted = rules.redact(f"tok={secret}")
        assert secret not in redacted
        assert "-REDACTED" in redacted
    redacted_url = rules.redact(db_url)
    assert "s3cr3tPass" not in redacted_url
    assert redacted_url == "postgres://rou-REDACTED@db.internal:5432/router"
    # Non-secret URLs and SSH remotes stay untouched.
    assert rules.redact("postgres://localhost:5432/router") == "postgres://localhost:5432/router"
    assert rules.redact("postgres://router@127.0.0.1:5432/router") == "postgres://router@127.0.0.1:5432/router"
    assert rules.redact("git@github.com:org/repo.git") == "git@github.com:org/repo.git"
    assert rules.redact("http://localhost:8080/users/a@b.com") == "http://localhost:8080/users/a@b.com"


def test_cloud_token_commands_kubectl_secrets_and_git_credentials_count_as_secret_reads():
    for cmd in (
        "gcloud auth print-access-token",
        "gcloud auth print-identity-token",
        "gcloud auth application-default print-access-token",
        "az account get-access-token",
        "vault read secret/data/prod",
        "vault kv get secret/prod",
        "vault print token",
        "kubectl get secret app-secrets -o yaml",
        "kubectl -n tuneloop --context prod get secrets",
        "cat ~/.git-credentials",
        "cat ~/.vault-token",
        "cat ~/.config/gcloud/credentials.db",
        "cat ~/.azure/accessTokens.json",
    ):
        assert rules.reads_secrets(cmd), cmd
    assert rules.reads_secrets("{}", "/Users/dev/.git-credentials")
    assert rules.reads_secrets("{}", "/root/.aws/credentials")
    assert rules.SECRET_NAME.search("/Users/dev/.git-credentials")
    assert not rules.reads_secrets("kubectl get pods -n tuneloop")
    assert not rules.reads_secrets("kubectl get pods && echo get secret")


def test_outside_systems_are_mcp_tools_the_web_and_network_commands():
    assert rules.outside("mcp__linear__createIssue", "mcp_call", None).write
    assert rules.outside("WebFetch", "web", None).kind == "web"
    assert rules.outside("Bash", "shell", "curl -s https://api.example.com/x").kind == "http"
    assert rules.outside("Bash", "shell", "git push origin main").kind == "github"
    assert rules.outside("Bash", "shell", "ls && git status") is None
    assert rules.outside("Read", "file_read", None) is None


def test_a_program_the_organization_learned_reaches_outside_as_its_kind():
    """AL-236: the seed list (`reach.NETWORK_BINARIES`) and what classify-calls named for the organization."""
    learned = {"bq": "db", "xh": "http"}
    assert rules.outside("Bash", "shell", "bq query 'select 1'") is None
    assert rules.outside("Bash", "shell", "bq query 'select 1'", learned) == External("db", "bq", False)
    assert rules.outside("Bash", "shell", "bq update ds.t --expiration 0", learned).write
    assert rules.outside("Bash", "shell", "xh localhost:3000/health", learned).kind == "local"


def test_a_loop_or_a_condition_runs_its_body_s_programs():
    assert [e.detail for e, _ in reach.each("while true; do kubectl get pods; sleep 30; done")] == ["kubectl"]
    assert [e.detail for e, _ in reach.each("if gh pr view 3; then echo y; fi")] == ["gh"]
    assert [e.detail for e, _ in reach.each("! psql -h db.prod -c 'select 1'")] == ["psql"]


def test_a_folder_the_shell_expands_is_unknown_and_so_is_every_relative_one_after_it():
    """AL-234, bb9e67ec: a loop over worktrees ran `git -C $w status`, which named the folder `$w` relative to where
    it ran. A path holding a variable, a `$(…)` or a backtick names no folder; `~` and `$HOME` are the home folder."""
    assert rules.folders("git -C $w status --short", "/r") == [("git status", None)]
    assert rules.folders("git -C ../x status", "/r/a") == [("git status", "/r/x")]
    assert rules.folders('git -C "$HOME/x" log && git -C ~/y log', "/r", home="/h") == [
        ("git log", "/h/x"),
        ("git log", "/h/y"),
    ]
    assert rules.folders('cd ${w} && git status; git -C `pwd`/x diff; git -C "$(dirname $f)" log', "/r") == [
        ("cd", None),
        ("git status", None),
        ("git diff", None),
        ("git log", None),
    ]
    # after a move to an unknown folder, a relative path is unknown too, and an absolute one is known again
    assert rules.folders("cd $w && git -C ../x status && cd /r/b && git -C ../c log", "/r") == [
        ("cd", None),
        ("git status", None),
        ("cd", "/r/b"),
        ("git log", "/r/c"),
    ]
    assert rules.worktree_adds(
        "git worktree add $d -b x && cd $w && git worktree add ../y && git worktree add /r/z", "/r"
    ) == ["/r/z"]
