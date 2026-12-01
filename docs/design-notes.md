# Design notes

Running record of decisions and ideas. Each idea carries a status so nothing is silently dropped:
**adopted**, **planned**, **evaluating**, or **rejected** (with the reason).

## Decisions taken

- **References are strings.** `"$components"`, `"$components[2]"`, `"$components[1,4,7]"`. They
  are only interpreted where an input field is declared with `ref()`, so plain string fields never
  treat a leading `$` specially. The model-facing JSON Schema shows the strict grammar; validation
  tolerates whitespace inside the brackets. A whole reference to a step or stored result in a
  plain field is refused at validation rather than passed on as text: a model that wrote it
  meant the result, and an operation handed `"$drone"` fails somewhere far from the cause.
- **Results are session-scoped.** A result store keyed by session id, with a TTL and a cap,
  lets a later tool call reference an earlier call's result by name. That is the whole point of
  a write step such as `orders.reserve { refs: ["$components"] }`.
- **Step schemas are closed.** A step with an unknown key (`operation` instead of `op`) is an
  error naming the key, never silently ignored.
- **Every operation has provenance.** A collection result is its own provenance; a count or a
  group can attach the entities it was computed from with `withSources`, and `sources` on the
  operation declares that statically so references to it can be type-checked before execution.
- **Presentation is inferred.** A step referenced by a later step in the same plan gets a
  preview; a terminal step gets the read budget. Steps and operations can override.
- **Hard caps error, soft caps notify.** The runtime never chops a result silently: a hard cap
  is an error asking the model to narrow the query; a soft cap inside an operation is a notice
  that the formatter must render.
- **Structured `toJSON()` on every error** is part of the public contract. Adapters and the MCP
  server can `JSON.stringify` an error without leaking a stack.
- **`formatPath` concatenates segments.** A leading numeric index is `input[0]`, never `input.[0]`.
- **Array summaries parenthesise top-level unions and intersections**, including `{A} & {B}`,
  using brace depth so `{ a: string | number }[]` stays unparenthesised.
- **No file over 1,000 lines.** Enforced by `tools/file-length.test.ts`.
- **The supply-chain example is the acceptance suite.** Six parts with UUID-style ids, four
  Contains links and one Requires link, and thirteen scenarios as tests that assert the exact
  model-facing text, plus a test that no scenario prints an internal identifier. That suite, not
  an invented fixture, is the acceptance bar.
- **Fuzzy is not edit distance.** It tolerates casing, punctuation, whitespace and placeholder
  brackets in either direction. Edit distance made near-identical labels match each other, which
  turned a disambiguation scenario into a wrong answer.
- **Handlers choose displayed fields with `showFields`.** The formatter never sniffs plan input;
  `details` asks for `"all"` or the named fields, and `"all"` omits a field that repeats the label.
- **A tool's scope is enforced at execution.** `execute({ include })` filters the registry before
  validation, so an operation a tool does not advertise is unknown to plans sent through that
  tool. Both adapters pass their `include` through. Before this, `include` only shaped the
  description and schema, and any registered operation stayed callable.
- **Provenance headers everywhere.** A count or a group with sources renders as
  `id (parts): N matched`; only results with no entities behind them use the bare forms.
- **Anthropic and MCP were the first adapters (0.1).** Anthropic tools wrap a plan schema
  (`strict: true` by default; session id shared across tool calls). MCP exposes `run_plan`,
  `describe_operations` and `get_result`. The other families in `@weftai/providers` follow the
  same shape: one bound tool, rendered in each host's wire format.
- **Domain file contract.** Default export `{ registry, createContext(fixturePath?) }`. The CLI
  loads TypeScript through jiti and `pathToFileURL`.
- **Decisions fail open.** A `Decider` must not throw; when it cannot answer it returns empty
  `Answers`, every accessor takes a fallback, and a `Gate` returns its `failOpen` verdict, so an
  unavailable decider means the application behaves as it did before. `tighten` moves a verdict
  only towards the strict end. Questions are checked at definition time: one question per prompt,
  snake_case ids, and an abstain option on every choice unless refused.
- **`ref()` metadata uses `Symbol.for`.** A WeakMap is the fast path, but a global symbol on the
  schema means a second copy of `weftai` (CLI + jiti, bundlers) can still see `$ref` fields.

## Ideas

| # | Idea | Status | Notes |
|---|------|--------|-------|
| 1 | Property-based tests (fast-check) for parser round trips, path helpers and validator robustness | adopted | The validator must never throw on arbitrary JSON; parsers must round-trip. |
| 2 | `explain` mode: return the dependency levels and per-step summaries without executing | planned | Cheap dry run for the CLI, debugging and a model self-check. |
| 3 | Prompt-injection hardening in the formatter | adopted | Labels and properties come from user data and land in model-facing text. Control characters and newlines become spaces, whitespace collapses, values are capped at 120 characters, and every data line is indented, so a label cannot forge a step header like `components (parts): 0 matched`. |
| 4 | Confirmation hook before `write` steps | adopted | `confirmWrites` and an operation's `approval` make a write wait for a person: it ends `waiting` with a request in `pending`, and a rerun carrying `decisions` resumes the plan (ADR-0016). |
| 5 | Deterministic ordering contract | planned | Operations declare `ordering: "stable" | "unspecified"`; for unspecified results the runtime sorts by label then key so ordinals cannot drift between calls. |
| 6 | Token estimator plug-in | adopted | `createFormatter({ estimateTokens })` takes any tokenizer; the default is chars/4. Budgets stay in tokens. |
| 7 | Tracing hooks shaped like OpenTelemetry spans | planned | No dependency; expose `onSpan(start, end, attributes)` so any exporter can attach. |
| 8 | Result-store adapters (Redis, encrypted) | evaluating | The `ResultStore` interface and the in-memory store ship; no other store does yet. |
| 9 | Step result caching within a session | evaluating | Re-running an identical read step against an unchanged context could reuse the earlier result. Needs a `contextVersion(ctx)` hook to be safe. |
| 10 | `weftai doctor`: lint a registry for DX problems | planned | Missing examples, descriptions under N words, operations whose names differ by one character, fields without descriptions. |
| 11 | Evaluation harness measuring round trips per scenario | planned | Turns hand-counted "structural counts" into an automated metric. |
| 12 | Cost hints on operations (`cost: "cheap" | "expensive"`) rendered in descriptions | evaluating | Nudges the model toward cheap operations first. |
| 13 | Streaming step results as they finish | evaluating | `runtime.stream(plan)` as an async iterator for UIs. |
| 14 | Conditional steps (`when` guards) | rejected | Control flow that depends on inspecting a result belongs to the model; a batch finishes, returns, and accepts a continuation. |
| 15 | Plan format version field | rejected for now | Adds noise to every call; revisit when the format changes incompatibly. |
| 16 | Structured `toJSON()` on every error | adopted | Adapters and the MCP server need a stable error shape. |
| 17 | Benchmarks (`vitest bench`) for the walker and validator on large inputs | planned | Guards against accidental quadratic behaviour. |
| 18 | Message catalogue for model-facing strings | evaluating | Would allow localisation and A/B testing of phrasing without touching logic. |
