"""Standing a gateway up in front of a mock upstream.

The gateway reads published snapshots from Postgres. It does not read a
configuration file and it does not accept a key from the environment as
anything other than a shim, so a check that wants a gateway in front of its
mock has to create an organization, publish a configuration and mint a key
first. That is a database, two `router` invocations and two rows written with
`psql`, and this is the one place that knows how.

**The organization and the key are inserted directly.** The control plane is
the only thing that creates either in a real deployment, and these checks run
without it. A key is only a sha256 and a twelve-character prefix to the
gateway (`crates/core/src/keys.rs`), and its `user_id` names nobody: there is
no `users` table in a database only `router migrate` has run against, and
nothing on the request path reads the column.

**Sealing is not done here.** `router publish` reads the same `*_env` variables
the configuration file names, seals them with the master key, validates the
result with the same functions the gateway runs when it loads a snapshot, and
writes it. A Python implementation of AES-256-GCM would be a third spelling of
the contract `docs/control-plane.md` calls the highest-risk detail in the
project -- and the first one nobody would notice going wrong, because these
checks only ever seal material they also supply.

Each run gets its own organization, named for the check and the process, so
several checks can share one database without seeing each other's configuration
and a re-run never collides with the wreckage of one that died half way. Nothing
is cleaned up: the database these point at is a throwaway, and an organization
left behind costs a row. Deleting one would cascade to its keys and its
published versions, which is a control-plane action with consequences, and not
something a test harness should be reaching for.
"""

import hashlib
import json
import os
import secrets
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# Which build these drive. The checks in this directory are split between debug
# and release and always have been -- the statusline one has to be release
# because it runs `deploy/statusline.sh`, which is what a developer's machine
# runs -- so this follows whatever the caller already decided rather than
# picking for them. A harness that quietly used the other build would report a
# fix as still broken, or a break as fixed.
ROUTER = os.path.join(ROOT, "target/debug/router")
GATEWAY = os.path.join(ROOT, "target/debug/tuneloop-gateway")


def use(bin_dir):
    """Drive the binaries in `bin_dir` (absolute, or relative to the repo)."""
    global ROUTER, GATEWAY
    if not os.path.isabs(bin_dir):
        bin_dir = os.path.join(ROOT, bin_dir)
    ROUTER = os.path.join(bin_dir, "router")
    GATEWAY = os.path.join(bin_dir, "tuneloop-gateway")
    require_binaries()

# A throwaway master key, committed on purpose. Everything these checks seal is
# a mock credential they made up a line earlier; the key that opens them has to
# be the same in the publish and in the gateway, and hard-coding it here is what
# makes that true without a step an operator has to remember.
CONFIG_KEY = "00000000000000000000000000000000000000000000000000000000000000ff"

_migrated = False
_provisioned = 0


def database_url():
    """Where these checks publish to.

    Deliberately not defaulted to anything. A check that quietly invented a
    connection string would either fail in a way that looks like a routing bug
    or, worse, write into a database somebody cares about.
    """
    url = os.environ.get("TUNELOOP_TEST_DATABASE_URL") or os.environ.get("DATABASE_URL")
    if not url:
        raise SystemExit(
            "These checks need a Postgres to publish into. Start a throwaway one:\n"
            "\n"
            "  docker run -d --rm --name tuneloop-check-pg -p 5433:5432 \\\n"
            "      -e POSTGRES_PASSWORD=test -e POSTGRES_DB=tuneloop_test postgres:17-alpine\n"
            "  export TUNELOOP_TEST_DATABASE_URL="
            "postgres://postgres:test@127.0.0.1:5433/tuneloop_test\n"
        )
    return url


def _router(args, env=None, check=True):
    env = dict(env or os.environ)
    env.setdefault("DATABASE_URL", database_url())
    env.setdefault("TUNELOOP_CONFIG_KEY", CONFIG_KEY)
    result = subprocess.run(
        [ROUTER] + args, cwd=ROOT, env=env, capture_output=True, text=True
    )
    if check and result.returncode != 0:
        raise SystemExit(
            f"`router {' '.join(args)}` failed:\n{result.stderr or result.stdout}"
        )
    return result


def _psql(sql, *params):
    """Run one statement, with `:'p1'`-style psql variables for its values."""
    args = ["psql", database_url(), "-v", "ON_ERROR_STOP=1", "-qAt"]
    for i, value in enumerate(params, 1):
        args += ["-v", f"p{i}={value}"]
    result = subprocess.run(args, input=sql, capture_output=True, text=True)
    if result.returncode != 0:
        raise SystemExit(f"psql failed:\n{result.stderr or result.stdout}\n{sql}")
    return result.stdout


def org_id(check):
    """An organization nobody else is using.

    The process id keeps two checks running at once apart, and keeps a re-run
    clear of the wreckage of one that died half way. The counter keeps one
    check's own calls apart, which matters because several of them stand a
    gateway up more than once -- the Bedrock checks run the whole path twice,
    once per credential style.
    """
    global _provisioned
    _provisioned += 1
    return f"org_{check}_{os.getpid()}_{_provisioned}"


def provision(config_yaml, org, env=None):
    """Create an organization, publish `config_yaml` to it, and mint a key.

    `env` is the environment the gateway will run with; the publish runs with it
    too, because the configuration names `*_env` variables and the seal happens
    at publish time. It is mutated to carry what the gateway needs and returned
    alongside the key.
    """
    global _migrated
    env = dict(env if env is not None else os.environ)
    env["DATABASE_URL"] = database_url()
    env["TUNELOOP_CONFIG_KEY"] = CONFIG_KEY

    if not _migrated:
        _router(["migrate"], env)
        _migrated = True

    _psql(
        "insert into organizations (id, name, slug) values (:'p1', :'p1', :'p1');",
        org,
    )

    with tempfile.NamedTemporaryFile("w", suffix=".yaml", delete=False) as handle:
        handle.write(config_yaml)
        config_path = handle.name
    try:
        _router(["publish", "--org", org, "--config", config_path], env)
    finally:
        os.unlink(config_path)

    # The format `control-plane/packages/store/src/keys.ts` mints.
    key = "tl_sk_" + secrets.token_hex(24)
    _psql(
        "insert into api_keys (id, org_id, user_id, name, prefix, hash)"
        " values (:'p1', :'p2', 'u_check', 'check', :'p3', :'p4');",
        "k_" + secrets.token_hex(6),
        org,
        key[:12],
        hashlib.sha256(key.encode()).hexdigest(),
    )
    return key, env


def publish(config_yaml, org, env):
    """Publish a new version over an organization that already exists.

    For checks that want to watch a gateway pick up a change.
    """
    with tempfile.NamedTemporaryFile("w", suffix=".yaml", delete=False) as handle:
        handle.write(config_yaml)
        config_path = handle.name
    try:
        published = _router(["publish", "--org", org, "--config", config_path], env)
    finally:
        os.unlink(config_path)
    return int(published.stdout.strip())


def wait_healthy(port, proc, timeout_s=20):
    """Block until the gateway answers, or say why it never will."""
    import time
    import urllib.request

    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=1) as r:
                return json.loads(r.read().decode())
        except Exception:
            if proc.poll() is not None:
                stderr = proc.stderr.read().decode() if proc.stderr else ""
                raise SystemExit("gateway exited:\n" + stderr) from None
            time.sleep(0.1)
    raise SystemExit("gateway did not become healthy")


def start(env, port, stderr=subprocess.PIPE):
    """Run the gateway, and wait for it to be serving."""
    proc = subprocess.Popen(
        [GATEWAY], cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=stderr
    )
    wait_healthy(port, proc)
    return proc


def require_binaries():
    """Fail with the fix rather than with `No such file or directory`.

    `cargo test` does not refresh these, so a stale binary looks like a real
    regression -- see `docs/control-plane.md`'s verification section.
    """
    missing = [path for path in (ROUTER, GATEWAY) if not os.path.exists(path)]
    if missing:
        raise SystemExit(
            "build first: cargo build\n  missing: " + ", ".join(missing)
        )


if __name__ == "__main__":
    require_binaries()
    print(f"database  {database_url()}", file=sys.stderr)
