# weftai

## 0.8.0

### Minor Changes

- 32f6e2b: A write may wait for a person (ADR-0016 in the Python line): operations declare `approval` (`"always"`, `"never"` or a function) and an optional read-only `preview`, and the runtime's `confirmWrites` covers the rest. A waiting write ends with the new status `waiting` and an `ApprovalRequest` in `pending`; steps that read it are skipped and later writes are held. The host resumes the kept plan with `rerun` and `decisions`. New: `onStepWaiting`, `approvalTtlMs`, five `approval.*` issue codes, `pending` on bound tool results, and `toBeWaiting` / `decide` in `@weftai/testing`. The MCP server no longer reports a waiting run as an error, and the CLI prints `waiting`. npm skips 0.7.0, whose publish failed (the registry answered 404 for the token).

## 0.7.0

### Minor Changes

- f98ca69: A plan may rerun an earlier one with some steps changed: `rerun` names a step of an earlier plan in the session and `steps` holds only the steps to replace or add. Steps that succeeded and read nothing that changed are reused, not run; a write that succeeded never repeats unless the rerun names it. `buildRerun`, `createMemoryPlanStore`, `PlanStore` and `PlanRecord` are new, and runtimes take a `plans` option.

## 0.6.0

### Minor Changes

- d7ad8a4: Operations carry `annotations` (`readOnly`, `destructive`, `idempotent`, `openWorld`), named and
  defaulted as MCP's tool annotations are: a write is destructive and not idempotent, and anything
  may reach outside the process, unless it says otherwise. Declaring `readOnly` against `effects`,
  or `destructive` on a read, is a definition error. `describe` gives every write an `effect:` line
  saying whether it is destructive or safe to repeat, so the model knows before it plans. Standard
  operations are `openWorld: false`.
  
  A plan step may carry a `note`: one plain sentence, at most 200 characters (`NOTE_MAX_CHARS`),
  saying what the step is for. It is never executed or shown back to the model; it is on the
  validated step, the step result, the trace and every hook, for a host's approval prompt,
  progress line or log.
  
  `@weftai/mcp` annotates its three tools. `describe_operations` and `get_result` are local reads;
  `run_plan`'s hints are read off the operations it can run (`planAnnotations`), so a client no
  longer has to assume every tool is destructive and open-world.

## 0.5.2

### Patch Changes

- 4eaab21: `Gate` and `Decomposition` now read a noul as the probability of yes. An answer's probability is the probability of the value it gives. So a noul answered no with 0.95 used to clear a 0.8 gate, and it added 0.95 to a weighted score as if it were a confident yes. A confident no now fails open at a gate and pulls a score down. The docs that described a noul's probability as the probability of yes now say what an answer actually carries.
- 09413c4: A write step now runs on its own, in the order the plan wrote it. It starts after every step written before it has finished, and no step written after it starts until it is done. Two writes with no reference between them used to run at the same moment. Reads with no write between them still run together, and a failed write still skips only the steps that reference it.

## 0.5.1

### Patch Changes

- c8b1779: Complete package pages. Every package links its source, home page and issues, lists keywords,
  and ships the licence in its tarball. The READMEs are rewritten: the core quick start runs as
  written and shows its real output, every link works from npm, and each package says how to
  install it and what it offers.

## 0.5.0

### Minor Changes

- `validatePlan` reports a whole reference written into a plain field (`ref.in_plain_field`)
  when it names a step in the plan or a stored result. Plain fields are still never resolved;
  the plan used to run with the operation handed the reference's own text.

## 0.4.0

No changes in this release.

## 0.3.0

### Minor Changes

- Re-synced with the Python `weftai` package, which moves to 0.3.0 in the same release.
  `tools/surface.json` records the version both must carry and a test on each side asserts it.
- **`weftai/decisions`**: typed questions with closed answer sets, for the small judgements an
  agent host makes hundreds of times a turn and currently makes with regexes and thresholds.

  `noul()`, `choice()` and `score()` beside `value()` and `collection()`; an `Answers` reader
  whose every accessor takes a fallback; a `Decider` interface and a `NullDecider` that answers
  nothing. `Batch` collects a turn's questions into one round trip. `Gate` carries a threshold
  and the verdict to use when it is not met, and `Gate.tighten` composes verdicts in one
  direction only, so a probabilistic call can sit beside an authority decision without being
  able to grant anything. `Calibration` applies a temperature per answer kind, because the
  published error runs in opposite directions for yes/no answers and for choices.

  `Decomposition` is the one that matters most: a judgement split into atomic questions and
  recombined with fitted weights. A composite question answered once is the shape that measures
  worst, so `choice()` adds an abstain option unless refused and the builders reject a prompt
  containing two questions.

  The wording, the thresholds and the authority stay with the host. No new dependency.

## 0.2.5

### Patch Changes

- Re-synced with the Python `weftai` package. The two are one library with two
  implementations, and they had drifted to npm 0.2.1 against PyPI 0.2.4 with nothing
  comparing them. `tools/surface.json` now records the version both must carry, and a test
  on each side asserts its own packaging against it, so the lines cannot separate unnoticed
  again.
- `tools/surface.json` also records every name both packages export and every difference one
  language forces on the other, each with its reason. `tools/surface.parity.test.ts` enforces
  it here and `tools/test_surface_parity.py` enforces it in the Python repository, reading
  the same file. Nothing compared the two public surfaces before, which is how the Python
  root came to sit fifty type names behind this one for four releases.

  Fifteen names stay TypeScript-only on purpose: `z`, and the fourteen
  `z.output<typeof Schema>` aliases that zod requires and pydantic does not, because there
  the model class is already the type.

## 0.2.1

### Patch Changes

- 8233fe9: Use the supply-chain domain in the published README examples and in the `CollectionType` doc
  comment, so every shipped example matches the reference domain the test suites use.

## 0.2.0

### Minor Changes

- 031b2b4: Add wire-format provider families and a model capability catalog, and fold Claude tools into `@weftai/providers/anthropic`.

## 0.1.1

### Patch Changes

- 7940f89: Preserve record value schemas in strict JSON schema output so valid record entries are accepted.
  
  Keep truncation counts accurate when both per-step and total response budgets apply.

## 0.1.0

### Minor Changes

- 9b9b491: Initial public API: core runtime, Anthropic and MCP adapters, CLI, and test helpers.
