-- Each signal carries its own instructions (docs/internal/classifier-models.md §3).
--
-- The classifier prompt used to define every `task_type` value, the phases
-- that separate one task from the next, and complexity's tie-break, all in
-- shared text, while 008's seed gave the `task_type` values empty
-- descriptions. That text now lives on the signals and their values, and the
-- shared prompt says only what holds for any signal. So the seed changes --
-- and an organization's copy of it has to change with it, or the definitions
-- that left the prompt reach nobody.
--
-- The seed, which is the gateway's `Signals::seed()` exactly. A Rust test
-- holds this block to it (`the_control_plane_seeds_what_the_gateway_calls_the_seed`),
-- because a single differing byte would put a `signals:` block into every
-- organization's snapshot on its next publish.
update system_routing_template
   set document = document || jsonb_build_object('signals', $seed$
[
  {
    "name": "task_type",
    "method": "llm",
    "description": "the USER'S GOAL, not the agent's activity (an implement task\nwhere the agent reads code all turn is still coding:implement). A question\ninside an implementation is coding:implement, not coding:explore. For a turn\nthat starts a new task, the DELIVERABLE the user wants.\nIts phases are DIFFERENT tasks even on the same subject: understanding how\nsomething works (explore), deciding how to change it (plan), building it\n(implement), and testing it as an ask of its own (testing). \"How does this\nwork?\" → explore; \"how should we structure this?\" → plan; \"ok, implement it\"\n→ a new implement task starts there.\nBut execution keeps its satellites: while building, fixing what was just built\n(its test fails, review findings on its fresh code), clarifying the plan being\nexecuted, and tests that ride along with the build (\"implement X with tests\")\nall stay coding:implement.\nWatching a feature's output to understand its behaviour is coding:explore, not\ntesting or debug.",
    "values": [
      {
        "name": "coding:plan",
        "description": "a decision about how to build something (\"how should we…\", weighing options or trade-offs). A decision is a deliverable: plan applies even though no change is requested yet. Judgment on an approach not yet built is plan."
      },
      {
        "name": "coding:implement",
        "description": "new code or changed behavior"
      },
      {
        "name": "coding:debug",
        "description": "something broken BEFORE this task started, made to work again. Diagnosing a reported problem is debug even while every turn is a question — the deliverable is the thing working again. Analyzing data from production or elsewhere is typically debug."
      },
      {
        "name": "coding:review",
        "description": "judgment on written code or a diff"
      },
      {
        "name": "coding:explore",
        "description": "an answer about how things currently work: the code, the repository, what has changed in it"
      },
      {
        "name": "coding:testing",
        "description": "tests or a verification pass as the ask in itself"
      },
      {
        "name": "writing:doc",
        "description": "a document"
      },
      {
        "name": "writing:email",
        "description": "a message to humans"
      },
      {
        "name": "writing:summary",
        "description": "a summary"
      },
      {
        "name": "other",
        "description": "harness machinery with NO work in flight. The same content while a task is in flight belongs to that task."
      }
    ]
  },
  {
    "name": "complexity",
    "method": "llm",
    "description": "how big the TASK this turn advances looked WHEN IT\nWAS ASKED — no hindsight. Complexity belongs to the task, so every turn\ninside it inherits it: \"do phase 5 now\" inside a multi-phase build is\nsubstantial, because the task is the build, not the phase.\nUnsure between two levels? Pick the LOWER one.",
    "values": [
      {
        "name": "trivial",
        "description": "one-liner; no thought required (typo, rename, bump a constant)"
      },
      {
        "name": "routine",
        "description": "clear scope, known shape, one or two files"
      },
      {
        "name": "substantial",
        "description": "multi-file, design decisions needed, but bounded"
      },
      {
        "name": "open-ended",
        "description": "ambiguous scope, exploratory, will iterate"
      }
    ]
  }
]
$seed$::jsonb)
 where id = 1;

-- 008's seed, which every organization's rows were copied from.
create temporary table previous_seed (signals jsonb) on commit drop;
insert into previous_seed values ($previous$
[
  {
    "name": "task_type",
    "method": "llm",
    "description": "the USER'S GOAL, not the agent's activity (an implement task\nwhere the agent reads code all turn is still coding:implement).",
    "values": [
      {
        "name": "coding:plan",
        "description": ""
      },
      {
        "name": "coding:implement",
        "description": ""
      },
      {
        "name": "coding:debug",
        "description": ""
      },
      {
        "name": "coding:review",
        "description": ""
      },
      {
        "name": "coding:explore",
        "description": ""
      },
      {
        "name": "coding:testing",
        "description": ""
      },
      {
        "name": "writing:doc",
        "description": ""
      },
      {
        "name": "writing:email",
        "description": ""
      },
      {
        "name": "writing:summary",
        "description": ""
      },
      {
        "name": "other",
        "description": ""
      }
    ]
  },
  {
    "name": "complexity",
    "method": "llm",
    "description": "how big the TASK this turn advances looked WHEN IT\nWAS ASKED — no hindsight. Complexity belongs to the task, so every turn\ninside it inherits it: \"do phase 5 now\" inside a multi-phase build is\nsubstantial, because the task is the build, not the phase.",
    "values": [
      {
        "name": "trivial",
        "description": "one-liner; no thought required (typo, rename, bump a constant)"
      },
      {
        "name": "routine",
        "description": "clear scope, known shape, one or two files"
      },
      {
        "name": "substantial",
        "description": "multi-file, design decisions needed, but bounded"
      },
      {
        "name": "open-ended",
        "description": "ambiguous scope, exploratory, will iterate"
      }
    ]
  }
]
$previous$::jsonb);

-- A field still holding 008's text takes the new seed's. One the organization
-- wrote stays as written: an edited or emptied description, a renamed signal,
-- a value it added.
update org_signals g
   set description = n.signal->>'description'
  from previous_seed p
 cross join lateral jsonb_array_elements(p.signals) as o(signal)
 cross join system_routing_template t
 cross join lateral jsonb_array_elements(t.document->'signals') as n(signal)
 where t.id = 1
   and g.method = 'llm'
   and o.signal->>'name' = g.name
   and n.signal->>'name' = g.name
   and g.description = o.signal->>'description';

update org_signal_values v
   set description = nv.value->>'description'
  from org_signals g
 cross join previous_seed p
 cross join lateral jsonb_array_elements(p.signals) as o(signal)
 cross join lateral jsonb_array_elements(o.signal->'values') as ov(value)
 cross join system_routing_template t
 cross join lateral jsonb_array_elements(t.document->'signals') as n(signal)
 cross join lateral jsonb_array_elements(n.signal->'values') as nv(value)
 where t.id = 1
   and v.signal_id = g.id
   and o.signal->>'name' = g.name
   and n.signal->>'name' = g.name
   and ov.value->>'name' = v.value
   and nv.value->>'name' = v.value
   and v.description = ov.value->>'description';
