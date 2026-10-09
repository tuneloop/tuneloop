# The classifier on any model, and on decision models

Extends [auto-routing.md](auto-routing.md) §6 and [signals.md](signals.md) §3.

## 1. What a person configures

`classifier:` takes a `kind`, and the Routing screen asks for it first:

| `kind` | Model it can name | Asked how |
|---|---|---|
| `llm` (default) | Any model an enabled provider serves traffic with | One JSON object: a forced tool call on Anthropic's wire, strict `json_schema` on OpenAI's two |
| `decision` | A model with a decision API: OpenAI's `gpt-6-luna`, TypeSafe's Jev | One `choice` question per `llm` signal and a yes/no question, answered with probabilities |

An `llm` classifier can be on Anthropic's API, Azure, Bedrock (API key or
access keys), or any OpenAI-format host. The one provider that cannot classify
is one that forwards each caller's credential (a subscription): the classifier
has no caller to borrow one from. Nor can a model the catalog declares
`supports_native_structured_output: false` on an OpenAI wire (Bedrock's
gpt-oss-120b): those wires are asked for a strict `json_schema`.

Decision models are **providers like any other**, not a key typed into the
classifier form. Keys stay sealed and rotate in one place, spend lands under
the provider, and OpenAI's decision model is the same `openai-platform`
provider (same key) as its GPT models.

- `openai-platform` / `gpt-6-luna` carries `decisions: openai`, meaning
  `POST /v1/decisions`. It still serves traffic as an ordinary Responses model.
- `typesafe` (`https://api.typesafe.ai`) and `openrouter`
  (`https://openrouter.ai/api`) each serve `jev-1.13`, with
  `decisions: typesafe`, meaning `POST /v1/systemone`. OpenRouter serves
  TypeSafe's path as-is. Jev has no chat endpoint, so it is
  `serves_traffic: false`: no alias, no `/v1/models` entry, no tier, and no
  named request reach it (`ResolveError::DecisionOnly`). The `openrouter` type
  carries only Jev today; pass-through OpenRouter is still deferred.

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
- SigV4 for whichever service the host is (`bedrock` or `bedrock-mantle`);
- `x-api-key` on Anthropic's wire.

The lowest reasoning rung a model declares is sent where the wire has a slot
for it. Publish builds the call too, so a classifier that cannot be reached is
refused with the reason instead of failing on a developer's turn.

## 3. Two questions instead of one

The classifier answers `starts_new_task` beside its labels:

- for an LLM, as a required boolean in the schema;
- for a decision model, as a `predicate` / `noul` with a probability.

A turn below 0.5 is routed on the lineage's **pinned** value of each signal the
classifier answers, rather than its own; header signals always come from the
current request. The labels routing used are what the record and the next pin
carry, so a run of continuations keeps the task's labels. A coin flip counts as new work, because a held-back escalation is the
expensive mistake.

Asked apart because one answer carrying both "is this new work" and "what kind
of work" is sticky: a task change mid-session tends to come back labelled as
the previous turn's type, and a missed escalation is the router's most
expensive mistake. The probability is recorded as `classifier_new_task` on the
spool record.

The `router classify` worker, which labels named traffic for the usage
screen, makes the same move. It has no pin, so a continuation takes the labels
of the previous labelled turn in its session and agent
(`Store::previous_labels`). It labels oldest first, one turn at a time, so that
turn is always labelled before the continuation is reached. A decision model
labels each message by what it asks for itself, so without this "ok, go on"
would be filed as `other`, and the `task_type` breakdown would mean different
things under the two kinds of classifier.

## 4. Measured

The same eight turns, sent through the gateway on `tuneloop-auto`, once per
classifier:

- two first-turn asks;
- four mid-session task changes, including the two Haiku had mislabelled;
- two continuations.

| Classifier | Labels | New task | Median | Cost / 8 |
|---|---|---|---|---|
| Jev 1.13 via OpenRouter (decision) | 8/8 | 8/8 | 224 ms | $0.0006 |
| gpt-6-luna (decision) | 8/8 | 8/8 | 130 ms | $0.0014 |
| Claude Haiku 4.5, Bedrock (llm) | 8/8 | 8/8 | 1,186 ms | $0.019 |
| DeepSeek V4 Flash, Azure (llm, chat) | 8/8 | 8/8 | 725 ms | $0.0017 |
| GPT-5.5, Bedrock (llm, Responses) | 8/8 | 8/8 | 1,344 ms | $0.067 |
| Gemini 3.8 Flash (llm, chat) | 7/8 | 7/8 | 2,142 ms | $0.007, one 3 s timeout |

Eight short synthetic turns are a smoke test, not an accuracy figure. Real
Claude Code turns carry far more context; replaying captured traffic is the
next measurement.
