# pi, as a client

Status: **a plan, not built** (2026-09-24). Everything below about pi comes from
reading `main` of [earendil-works/pi](https://github.com/earendil-works/pi)
(formerly `badlogic/pi-mono`; pi.dev's docs are thinner than its source), and
nothing has been verified against live traffic: the spool holds four user-agents
— `claude-cli`, `codex-tui`, `opencode`, `curl` — and no fifth, so pi has never
been pointed at this gateway. The one step that closes the gap is §7's real
session, the same way `opencode-go-provider.md` closed its own.

pi is a TypeScript coding agent (MIT, ~109k stars) whose `pi-ai` package is a
unified OpenAI/Anthropic/Google client; the agent speaks whichever wire a model's
entry declares. Against this gateway that wire is Anthropic Messages, and pi
speaks it more cleanly than any client we serve.

## 1. Why pi is the easy one

The reasons are absences. On the `/v1/messages` wire, and at pi's defaults:

- **No mid-conversation `role: system`.** pi folds later system messages into
  the leading system block unless a model's compat entry opts in
  (`supportsMidConvoSystemMessages`, default false). The refusal class that
  `qwen3.8-max` declared in PR #49 never fires, and the classifier's
  `role: system` skip never hides an ask.
- **No subagents.** `Turn::Subagent` has exactly one producer — `thread_source`
  on the Responses wire — and pi never produces it. A pi session is one thread;
  the pin's agent slot stays empty.
- **No `metadata.user_id`.** The coding agent never sets it.
- **No effort or `output_config` by default** (`supportsMidConvoEffort`, default
  false), so `Unmet::EffortUnsupported` stays cold.
- **Always `stream: true`**, so `translation_needs_stream` never fires.
- **`cache_control` lands where the prefix machinery expects it**: on the system
  block, the last tool definition, and the last conversation message — the
  placement `prefix-matching.md` was designed around for Claude Code.

What pi *does* send that Claude Code also sends — `thinking:
{type: "adaptive"}` on reasoning models, an `interleaved-thinking` beta, an
`eager_input_streaming` flag on tools — is already handled: adaptive thinking is
restated as legacy thinking (`capability.rs:343-345`), the beta passes the
Bedrock allowlist as one of the inert fourteen, and same-wire requests relay
byte-for-byte. These are the exact fields the t1/haiku 400s were about, and the
machinery that fixed those is wire-level, not client-level.

## 2. The client entry

There is no env var. pi ignores `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL`
(`litellm-notes.md` already records this), and the only stock way to point it at
a gateway is a compatible-endpoint provider in `<agent-dir>/models.json`
(default `~/.pi/agent`):

```json
{
  "providers": {
    "tuneloop": {
      "baseUrl": "http://127.0.0.1:4318",
      "api": "anthropic-messages",
      "apiKey": "tl_sk_…",
      "headers": { "x-tuneloop-repo": "tuneloop-router" },
      "compat": { "sendSessionAffinityHeaders": true },
      "models": [{ "id": "claude-opus-5-5", "reasoning": true }]
    }
  }
}
```

- `api: "anthropic-messages"` uses the official Anthropic SDK, so the request is
  `POST {baseUrl}/v1/messages` with the key in `x-api-key` — the second
  preference in `auth.rs:168-215`, accepted today.
- **`compat.sendSessionAffinityHeaders: true` is load-bearing.** See §4.
- `headers` are static per provider entry, which is the honest ceiling for
  `x-tuneloop-repo`: one value per machine, not per project. A per-project value
  would be a pi-side extension, not ours.
- pi's `/model` lists what `models.json` declares, not our `/v1/models`; the
  ids must match the published snapshot's. The `id[1m]` dual advertisement does
  nothing for pi — it exists for Claude Code's picker.
- There is no `.pi.env.example` to write. The models.json entry above is the
  whole client configuration; the `## pi` section of `deploy/CONNECT.md` is its
  four-line rendering.

## 3. What carries with no change

- **Capture.** pi's user-agent is `pi (darwin 23.6.0; arm64)` — a slashless
  first token, which `harness_from_user_agent` (`record.rs:527-536`) records as
  `harness = "pi"`, version null. pi's UA carries no version, so the dimension
  is name-only; there is nothing to parse.
- **Turn detection and classification.** The anthropic reader's structural rules
  apply; pi's asks are plain user text, so `pieces_anthropic` extracts them.
  Context files (`AGENTS.md`, `CLAUDE.md`) ride the leading system block, not
  mid-conversation system messages, so the `@`-mention recovery never needs to
  fire.
- **Capability gating.** §1's fields, plus context-window filtering, all act at
  the model level, not the client level.
- **Observability.** `x-tuneloop-route-model` and `x-tuneloop-task-type` ride
  every response for non-Claude-Code clients (`app.rs:3070-3125`).
- **Control plane.** Nothing is per-client; `harness` arrives on the usage row by
  itself, and savings partition on `coalesce(session_id, id), agent_id` needs
  nothing new.

## 4. The lineage row — the only required gateway change

`Lineage::read` (`lineage.rs:87-150`) knows three rows: Claude Code's headers,
Codex's `x-codex-turn-metadata`, and the generic `session-id` fallback. pi
states its session as **`x-session-affinity`** — a UUIDv7, one per session
file, stable across resume and branch — but only when the models.json entry sets
`sendSessionAffinityHeaders: true`; the header is off by default, and nothing
else pi sends carries the id.

Without a row, pi falls through to the generic fallback, finds no `session-id`
header, and lands in the null lineage. That is not a cosmetic gap: the pin key
is `pin:{tenant}:{len‖session_id}:{len‖agent_id}` (`pin.rs:11-13`), so every pi
session in the organization reads and writes **one shared slot** —
`pin:{tenant}::` — and so does every other sessionless client. Sessions would
poison each other's routing decisions; `GET /v1/route`, `router stats --by
session`, and the savings split all lose their dimension.

The row:

| harness | session | agent (the thread) |
|---|---|---|
| pi | `x-session-affinity` | none — the main thread |

- It keys on the **header**, like the Claude Code row does — `Lineage::read`
  takes a header closure and no user-agent, so there is no signature change. The
  UA is the *label* (§3), not the *key*. `x-session-affinity` means "this id is
  my session" in any client that sends it, which is why header presence alone is
  an honest match; if a second client ever reuses the header for something else,
  gating the row on `harness == "pi"` is the escalation, not the start.
- Placed after Claude Code and Codex, before the generic fallback.
- Tests in the corpus style of `lineage.rs:204-425`: a pi turn states its
  session; a blank value reads as absent (the `Some("")` guard at
  `lineage.rs:93` is the precedent); two pi sessions of one org never collide;
  a pi turn alongside a Claude Code turn resolves each to its own row.
- Pin, cache scope, and savings need nothing further — they consume the lineage
  they are given.

## 5. The hazard: compaction arrives with no lineage

pi's compaction and branch-summary calls deliberately set
`cacheRetention: "none"` — one-off summaries should not write cache — and the
affinity header is sent only when cache retention is not `none`. So the one pi
call you would most like attributed to its session is the one call that
**carries no session header at all**.

What arrives: no lineage, and a body whose leading content is a machine-written
"summarize this conversation" ask. The structural rules read a leading user
message as a turn start; it classifies as a developer task, routes through the
default tier, and — because its lineage is null — reads and writes the shared
`pin:{tenant}::` slot of §4. Claude Code's equivalent call carries its session
headers; pi's is the first housekeeping call that *loses* lineage on the way in.

The decision needs the captured shape, and the options in order of preference:

1. **Accept**, if compaction is rare enough and the misroute provably cheap. The
   ugly part is not the one summary call; it is the shared-slot write, and §7
   should first establish what else lives in that slot (probe traffic, mostly).
2. **A synthetic-strip or turn rule** recognizing the summarization opening, in
   the mechanism that already carries `TITLE_GENERATOR_OPENING`
   (`turn.rs:799`): no classifier spend, no default-tier excursion.
3. **A new `HarnessPrompt` kind.** A Rust change and a redeploy — the enum is
   closed on purpose (`TBD.md` carries it as such) — and it does not fix the
   lineage either, since a harness turn with a null lineage still rides the
   shared slot. It buys routing-by-rule and no classifier spend, nothing more.

Note that none of the three restores the session id; pi does not send it. The
mitigations differ only in what the unattributed call costs.

## 6. The egress decision

`x-session-affinity` is not on `NEVER_FORWARD` (`headers.rs:41-50`), so it
reaches providers. Keep it there. On the Fireworks egress the header is
load-bearing — Fireworks uses it for cache-replica routing, and pi's own
generated catalog enables it for Fireworks for exactly that reason — and it is
inert on Anthropic and Bedrock. It is also the lineage id, so forwarding it is a
documented identifier egress rather than a leak of anything secret. If that
trade is ever refused, the strip is a one-line `NEVER_FORWARD` addition, and
`scripts/pi-check.py` should pin whichever way is chosen.

## 7. The session that settles the rest

One real pi session against a local gateway — real agent traffic, not curl
loops, and long enough to trigger a compaction. Then read:

- **The spool**, as ground truth: the exact request shapes, the affinity header
  on ordinary turns, its absence on the compaction turn.
- **`router stats --by harness`**: pi rows exist, with sessions.
- **The classifier worker**: `task_type` and the `not_extractable` rate on pi's
  asks.
- **Calls per decision** next to Claude Code's 9.6 — pi's turn structure may
  decide more or less often.
- **Any provider 400s.** First suspects: `eager_input_streaming` on tool
  definitions toward Bedrock, and `cache_control` on tools toward Fireworks —
  pi's own compat declares the latter as a Fireworks rejection. Claude Code
  sends the same markers, so an existing 400 would already have been seen; a
  new one gets declared at the model scope it was measured
  (`provider-types-and-catalog.md`), not wider.

## 8. The plan, in order

1. **The lineage row** (§4): the only gateway change on the required path, with
   corpus tests. Day-sized.
2. **`## pi` in `deploy/CONNECT.md`** with §2's entry; this doc is the design,
   CONNECT is the four lines.
3. **`scripts/pi-check.py`**, in the per-client check-script tradition, driving
   the release binary against mock upstreams in pi's shape: the UA, the affinity
   header, adaptive thinking, the cache_control markers, `eager_input_streaming`,
   and a compaction-shaped turn asserting the shared slot is not written.
4. **The session of §7**, classified and read.
5. **The compaction decision** from that evidence (§5).
6. **Capability declarations** for whatever 400s the session surfaced, if any.

## 9. Punted, with reasons

- **Subagent handling.** pi has none; the agent slot stays empty by design.
- **A statusline.** `x-tuneloop-route-model` / `x-tuneloop-task-type` serve any
  client; a pi-side extension reading them is pi's code, not ours.
- **A pi `HarnessPrompt` kind.** Only if §5 lands there, and after the strip
  option is measured.
- **Control-plane changes.** Nothing is per-client; the `harness` column and the
  savings partition arrive on their own.
- **`[1m]` markers.** pi sends no context markers.
- **`count_tokens`.** pi does not call it.
- **`harness_version`.** pi's UA carries no version; there is nothing to parse
  and nothing to fix.
- **`harness` as a routing `Match` field.** No plan above asks for "pi routes to
  tier X"; user-defined signals are the generic mechanism, and this doc refuses
  to invent the requirement. If an organization ever needs it, that is a new
  `Match` field with its own costs, argued on its own evidence.
