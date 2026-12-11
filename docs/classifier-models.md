# The classifier on any model, and on decision models

> **Design record, not kept current** (2026-12-11). Built on 2026-10-08
> (f3d005b, PR #56). Since then the classifier is set on Gateway → Signals and
> kept in `org_classifier` (control-plane migration 025, #291), apart from
> routing; `router classify` is a one-off Job (#72); routing names lists, not
> tiers; and OpenRouter is reachable as a custom provider
> ([custom-providers.md](custom-providers.md)). The code is authoritative.

Extends [auto-routing.md](auto-routing.md) §6 and [signals.md](signals.md) §3.

## 1. What a person configures

`classifier:` takes a `kind`, and the Routing screen asks for it first:

| `kind` | Model it can name | Asked how |
|---|---|---|
| `llm` (default) | Any model an enabled provider serves traffic with | One JSON object: a forced tool call on Anthropic's wire, strict `json_schema` on OpenAI's two |
| `decision` | A model with a decision API: OpenAI's `gpt-6-luna`, TypeSafe's Jev | One `choice` question per `llm` signal, answered with a probability |

An `llm` classifier can be on Anthropic's API, Azure, Bedrock (API key or
access keys), or any OpenAI-format host. The one provider that cannot classify
is one that forwards each caller's credential (a subscription): the classifier
has no caller to borrow one from. Nor can a model declared
`supports_native_structured_output: false` on an OpenAI wire: those wires are
asked for a strict `json_schema`.

Decision models are **providers like any other**, not a key typed into the
classifier form. Keys stay sealed and rotate in one place, spend lands under
the provider, and OpenAI's decision model is the same `openai-platform`
provider (same key) as its GPT models.

- `openai-platform` / `gpt-6-luna` carries `decisions: openai`, meaning
  `POST /v1/decisions`. It still serves traffic as an ordinary Responses model.
- `typesafe` (`https://api.typesafe.ai`) serves `jev-1.13`, with
  `decisions: typesafe`, meaning `POST /v1/systemone`. Jev has no chat
  endpoint, so it is `serves_traffic: false`: no alias, no `/v1/models` entry,
  no tier, and no named request reach it (`ResolveError::DecisionOnly`).
- There is no `openrouter` type. One existed, serving only Jev, which TypeSafe
  serves directly; OpenRouter comes back, if it does, as a provider of its
  whole catalog.

Decision calls price from a `decisions` list. Output is free and input costs
$0.10/M on `gpt-6-luna` (not its Responses rate) and $0.042/M on Jev.

## 2. One call builder for both callers

`classify::Endpoint` resolves `(kind, model)` once into a protocol, a URL and an
auth. The request path and the `router classify` worker then call
`Endpoint::call` to get a request they POST unchanged, and `Endpoint::answer`
to read the reply. Neither knows which of the six protocols it is speaking:

- Bedrock InvokeModel
- `/v1/messages`
- `/v1/responses`
- `/v1/chat/completions`
- OpenAI decisions
- TypeSafe

What carries over from the relay:

- per-model URLs;
- Gemini's stripped `/v1`;
- SigV4 for Bedrock;
- `x-api-key` on Anthropic's wire.

The lowest reasoning rung a model declares is sent where the wire has a slot
for it. Publish builds the call too, so a classifier that cannot be reached is
refused with the reason instead of failing on a developer's turn.

## 3. One prompt, two renderings

The prompt is a shared preamble plus one block per signal.

- **The preamble** (`classify::DEFAULT_SYSTEM_TEMPLATE`, or an organization's
  own template) says only what holds for any signal: the role; "classify the
  TASK, not the message"; what counts as a task in flight, and that a turn
  continuing one keeps every label it has; that a new goal or a change of phase
  starts a new task; and how to read the transcript (slash commands, subagent
  entries, harness machinery). It names no signal's values.
- **Each signal's block** is its own `description` and its values'
  descriptions. `task_type` carries its deliverables (one per value), its
  phases, its satellites, and `other`'s definition. `complexity` carries "no
  hindsight" and "pick the LOWER one". An organization that renames a value or
  adds a signal gets a prompt about its own signals.

The phases are explore, plan, implement and testing-as-an-ask. Explore is one
of them, so "how should we restructure this?" after "how does this work?" is a
new plan task rather than a continuation of explore.

The same source renders twice:

| Classifier | Directive | Material |
|---|---|---|
| LLM | System message: the preamble and every block | The conversation |
| Decision | Each question's `instructions`: the preamble and that signal's block, then "the `<signal>` of the task it advances"; `choices` carry the value definitions | `input` / `state`: the conversation alone |

Neither decision API has a system-prompt slot: a question's `instructions` is
the only place a directive can go, and `input` / `state` is the material being
judged. An earlier layout put the whole system prompt into `input` and asked
each question "by what that turn itself asks for", so a decision model labelled
each message on its own and "ok, go on" came back `other`. It was patched with a
second question, `starts_new_task`, and with routing a continuation on the
lineage's pinned labels.

**That patch is gone.** Every classifier is asked to label the task the turn
advances, by the prompt, and its answer is what routing reads and what the
record and the next pin carry. There is no `starts_new_task` field, no
`classifier_new_task` on the record, no pinned-label substitution on the
request path, and no previous-turn lookup in the `router classify` worker. The
two paths cannot disagree about a continuation (review finding P3), because
neither rewrites the answer.

**Existing organizations.** Every organization holds its own copy of the seed,
copied once by control-plane migration 008, with empty `task_type` value
descriptions. Migration 011 writes the new seed into the template and upgrades
each copied field that still holds 008's text. A field the organization wrote
stays as written. That includes an edited description, a renamed signal, and a
value it added (which keeps whatever description it had, often none). Its test is
`signal-definitions-migration.test.ts`.

## 4. Measured

**The split was replayed on captured traffic** with `scripts/classifier-replay.py`.
Each turn is labelled with the prompt deployed before the split (`before`) and with
the new one (`after`), through the gateway's own call builder and parser
(`examples/classifier-replay.rs`). Haiku 4.5 on Bedrock is production's classifier.
There is no ground truth for a `task_type`, so every figure is agreement, judged
against how much Haiku disagrees with itself on an unchanged prompt.

Two corpora:

- **Production:** 245 turns, `--prod`. They are 12-turn windows from random points in 24
  lineages with five or more turns, out of 2,847 on the cluster. Most are Claude Code,
  with some opencode, from this team's own testing.
- **Local spool:** every labellable turn, 148 turns, 2026-09-07 to 09-21.

| | Production `task_type` | Production `complexity` | Spool `task_type` | Spool `complexity` |
|---|---|---|---|---|
| Haiku `before` vs itself (noise) | 233 / 245 | 218 / 245 | 142–145 / 148 | 129 / 148 |
| **Haiku `before` vs `after`** | **226 / 244** | **211 / 244** | **142 / 148** | **129 / 148** |
| gpt-6-luna vs Haiku `before` | 202 / 245 | 89 / 245 | 139 / 148 | 91 / 148 |
| Jev 1.13 vs Haiku `before` (reached through OpenRouter) | 221 / 245 | 163 / 245 | 134 / 148 | 86 / 148 |

Haiku's labels move no more than they move between two runs of the deployed
prompt. gpt-6-luna is deterministic (identical labels across runs); Jev nearly
so (97%). Both decision models disagree with Haiku on `complexity` far more than
Haiku disagrees with itself, and nothing here says which side is right. Most of
gpt-6-luna's `task_type` disagreements on production are one reading: a few
opencode follow-ups, repeated across the sample, that it calls `coding:plan` and
Haiku calls `coding:explore`.

The final wording took four corrections, each found by a replay:

1. An `other` defined by examples ("a lone greeting, pasted output…") pulled real
   asks into `other`.
2. Once every value had its own definition, "what have I committed today?" fitted none.
   explore's definition now names "the repository, what has changed in it". On a seed
   ladder `other` has no rule and goes to the default tier, so that drift would have
   sent status questions to Opus.
3. The deployed prompt's closing "Rules:" (continuations, subagent entries) had been
   folded into step 1. Restoring it at the end raised gpt-6-luna's continuation score
   from 31 to 37–38 of 51.
4. `other`'s definition keeps the deployed prompt's second sentence ("the same
   content while a task is in flight belongs to that task").

**Continuations, without `starts_new_task`.** 51 production turns are short
follow-ups to the turn before them in their lineage ("ok", "use your judgment",
twelve characters or fewer once any harness timestamp is removed). How often each
classifier kept the previous turn's `task_type`:

| Classifier | Kept (per run) | Labelled `other` |
|---|---|---|
| Haiku, `before` | 35, 35, 32, 35 | 0–2 |
| Haiku, `after` | 33, 32, 27, 29 | 3–4 |
| gpt-6-luna, `after` | 37 | 0 |
| Jev, `after` | 33, 37, 33, 34 | 1–2 |

gpt-6-luna and Jev keep continuations at least as well as production Haiku does,
which is what `starts_new_task` was added to get, and they do it without it.
Haiku on the new prompt keeps about four fewer. The whole gap is opencode turns
whose ask is "[Current time: …] use your judgment": the extractor passes
opencode's timestamp through as part of the ask, and under a prompt that defines
`other` as harness machinery, Haiku more often reads the turn as machinery. That
is an extractor gap (TBD.md), not a reason to keep the old layout.

**Latency and cost**, from an earlier smoke test of eight synthetic turns per
classifier (labels from the earlier layout, so only these two columns still
apply):

| Classifier | Median | Cost / 8 |
|---|---|---|
| Jev 1.13 via OpenRouter (decision) | 224 ms | $0.0006 |
| gpt-6-luna (decision) | 130 ms | $0.0014 |
| Claude Haiku 4.5, Bedrock (llm) | 1,186 ms | $0.019 |
| DeepSeek V4 Flash, Azure (llm, chat) | 725 ms | $0.0017 |
| GPT-5.5, Bedrock (llm, Responses) | 1,344 ms | $0.067 |
| Gemini 3.8 Flash (llm, chat) | 2,142 ms | $0.007, one 3 s timeout |
