"""The recipe agent (`recipe_agent.py`, AL-283, AL-289): Claude Code in a sandbox of the organization's base image
with no network, over its repos at their default branches, writes each repo's recipe; its calls through the relay."""

import io
import json
import tarfile

from test_image import mirror
from test_sandbox_fakes import tar_of
from tuneloop_mining import image, recipe, recipe_agent
from tuneloop_mining.replay import harness_image
from tuneloop_mining.sandbox.base import KIND, Exec, Recorded

ANSWER = {"repos": {"acme/r": {"status": "done", "note": "Node 22 from .nvmrc; npm ci"}}}
WROTE = {
    "acme-r/Dockerfile": b"ARG BASE\nFROM ${BASE}\n# .nvmrc asks for 22\nRUN npm i -g n && n 22\n",
    "acme-r/install.sh": b"n auto\nnpm ci || npm install\n",
    "RECIPE.md": b"(its instructions, left)",
}


class AgentSandbox(Recorded):
    """Claude Code's run, faked: it writes the recipe's files and answers in the schema's shape."""

    def __init__(self, wrote=WROTE, answer=ANSWER):
        super().__init__(answers=[(harness_image.LINK, Exec(0, "", ""))])
        self.wrote, self.answer = wrote, answer

    def exec(self, command, *, timeout, env=None):
        if "claude -p" in command:
            self.commands.append(command)
            self.envs.append(env)
            self.files["/recipe/<tar>"] = tar_of(self.wrote)
            result = {"type": "result", "subtype": "success", "num_turns": 9}
            if self.answer is not None:
                result["structured_output"] = self.answer
            return Exec(0, json.dumps({"type": "system"}) + "\n" + json.dumps(result) + "\n", "")
        return super().exec(command, timeout=timeout, env=env)


class Provider:
    name = "docker"

    def __init__(self, sb):
        self.sb, self.started = sb, []

    def start(self, image_ref, *, network=False, limits=None, labels=None, mounts=None):
        self.started.append((image_ref, network, labels, mounts))
        return self.sb


class Relay:
    def __init__(self):
        self.opened, self.closed = [], False

    def __call__(self, sb, gateway_url, key, tag, environment):
        self.opened.append((gateway_url, key, tag(), environment))
        return self

    def close(self):
        self.closed = True


def write(tmp_path, sb, repos=("acme/r",), provider="docker", **kw):
    m, c = mirror(tmp_path)
    p, relay = Provider(sb), Relay()
    p.name = provider
    got = recipe_agent.write(
        p, "base:1", "sha256:harness", [recipe_agent.Repo(r, m) for r in repos], model_id="bedrock/claude-opus-5-5",
        gateway_url="http://gw", key="tl_sk_mining", tag="recipe:o1/agent", labels={"tuneloop.dev/org": "o1"},
        open_relay=relay, **kw,
    )  # fmt: skip
    return got, p, relay, c


def test_the_agent_writes_each_repos_recipe_offline_and_its_files_come_back(tmp_path):
    sb = AgentSandbox()
    got, p, relay, c = write(tmp_path, sb)
    ((image_ref, network, labels, mounts),) = p.started
    assert (image_ref, network) == ("base:1", False), "the base: each repo's image is built from it; no network"
    assert mounts == {harness_image.MOUNT: "sha256:harness"}, "its Claude Code from the harness image"
    assert labels == {"tuneloop.dev/org": "o1", KIND: "recipe-agent"}
    with tarfile.open(fileobj=io.BytesIO(sb.files["/repos/acme-r/<tar>"])) as t:
        # The test mirror's HEAD (its default branch) is `fix`, whose tip is f6.
        assert {"m1.txt", "f6.txt"} <= {n.removeprefix("./") for n in t.getnames()}, "the default branch's tip"
    assert image.GIT_SYSTEM in sb.commands, "its checkouts trusted"
    md = sb.files["/recipe/RECIPE.md"].decode()
    for said in ("acme/r", "/repos/acme-r", "acme-r/Dockerfile", "acme-r/install.sh", "from=acme-r", "no network"):
        assert said in md, said
    assert "npm ci" in md, "the hand-written rules' guess, as a hint"
    assert json.loads(sb.files["/recipe/schema.json"])["properties"]["repos"]
    assert sb.files["/recipe/acme-r/Dockerfile"] == b"ARG BASE\nFROM ${BASE}\n", "nothing written yet"
    (ran,) = [cmd for cmd in sb.commands if "claude -p" in cmd]
    assert "--model bedrock/claude-opus-5-5" in ran and "Write" in ran.split("--allowedTools")[1].split("--")[0]
    assert "WebFetch" in ran.split("--disallowedTools")[1]
    assert relay.opened == [("http://gw", "tl_sk_mining", "recipe:o1/agent", None)] and relay.closed
    assert sb.closed

    assert got.error is None
    assert got.repos == {
        "acme/r": recipe_agent.Wrote(
            WROTE["acme-r/Dockerfile"].decode(), "n auto\nnpm ci || npm install\n", c["f6"], ANSWER["repos"]["acme/r"]
        )
    }


def test_one_run_writes_several_repos_each_in_its_own_folder(tmp_path):
    sb = AgentSandbox(
        wrote={
            **WROTE,
            "acme-api/Dockerfile": b"ARG BASE\nFROM ${BASE}\n",
            "acme-api/install.sh": b"go mod download\n",
        },
        answer={"repos": {**ANSWER["repos"], "acme/api": {"status": "done", "note": "Go from the base"}}},
    )
    got, _, _, _ = write(tmp_path, sb, repos=("acme/r", "acme/api"))
    md = sb.files["/recipe/RECIPE.md"].decode()
    assert "acme-api/Dockerfile" in md and "acme-r/Dockerfile" in md
    assert sorted(got.repos) == ["acme/api", "acme/r"]
    assert got.repos["acme/api"].install == "go mod download\n"


def test_a_repo_the_agent_left_unwritten_is_left_out_and_said(tmp_path):
    sb = AgentSandbox(wrote={**WROTE, "acme-api/install.sh": b"go mod download\n"})
    got, _, _, _ = write(tmp_path, sb, repos=("acme/r", "acme/api"))
    assert list(got.repos) == ["acme/r"], "no Dockerfile for acme/api"
    assert got.error is None
    assert got.unwritten == ["acme/api"]


def test_on_modal_no_step_of_the_image_reads_the_repo(tmp_path):
    """AL-299: Modal's builder runs a `RUN --mount` step without its mount, and a COPY would leave the default
    branch's files, newer than the sessions' commits, in the image their runs use. So on Modal the image reads none
    of the repo: what the agent reads here goes into the steps as values, and caches warm in install.sh, at the
    session's own commit."""
    sb = AgentSandbox()
    write(tmp_path, sb, provider="modal")
    md = sb.files["/recipe/RECIPE.md"].decode()
    assert "/repos/acme-r" in md, "read here, by the agent"
    assert "from=acme-r" not in md and "--mount=type=bind" not in md, "never by the build"


def test_an_agent_fixing_a_failed_build_starts_from_its_files_and_is_told_what_failed(tmp_path):
    sb = AgentSandbox()
    so_far = {"acme/r": recipe_agent.SoFar("ARG BASE\nFROM ${BASE}\nRUN apt-get install -y nodejs-22\n", "npm ci\n")}
    write(tmp_path, sb, so_far=so_far, failure="docker could not build the image: E: Unable to locate package")
    assert sb.files["/recipe/acme-r/Dockerfile"] == so_far["acme/r"].dockerfile.encode()
    assert sb.files["/recipe/acme-r/install.sh"] == b"npm ci\n"
    md = sb.files["/recipe/RECIPE.md"].decode()
    assert "Unable to locate package" in md and "failed" in md


def test_an_agent_that_gives_no_answer_or_writes_no_repo_wrote_nothing(tmp_path):
    got, _, _, _ = write(tmp_path, AgentSandbox(answer=None))
    assert got.error and got.error.startswith("the agent gave no answer")
    (tmp_path / "2").mkdir()
    got, _, _, _ = write(tmp_path / "2", AgentSandbox(wrote={"acme-r/install.sh": b"npm ci\n"}))
    assert got.error == "the agent wrote no repo's Dockerfile and install script"


def test_a_written_repo_is_saved_as_the_agents_version(tmp_path):
    """What the agent wrote for a repo, as `recipe.save` takes it."""
    got, _, _, c = write(tmp_path, AgentSandbox())
    assert got.repos["acme/r"].version_args(provider="docker", base_image="base:1") == {
        "dockerfile": WROTE["acme-r/Dockerfile"].decode(),
        "install": "n auto\nnpm ci || npm install\n",
        "read_at": c["f6"],
        "written_by": "agent",
        "note": ANSWER["repos"]["acme/r"],
        "provider": "docker",
        "base_image": "base:1",
    }
    assert recipe.context_name("acme/r") == "acme-r"
