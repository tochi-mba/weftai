# @weftai/mcp

## 0.8.0

### Minor Changes

- 32f6e2b: A write may wait for a person (ADR-0016 in the Python line): operations declare `approval` (`"always"`, `"never"` or a function) and an optional read-only `preview`, and the runtime's `confirmWrites` covers the rest. A waiting write ends with the new status `waiting` and an `ApprovalRequest` in `pending`; steps that read it are skipped and later writes are held. The host resumes the kept plan with `rerun` and `decisions`. New: `onStepWaiting`, `approvalTtlMs`, five `approval.*` issue codes, `pending` on bound tool results, and `toBeWaiting` / `decide` in `@weftai/testing`. The MCP server no longer reports a waiting run as an error, and the CLI prints `waiting`. npm skips 0.7.0, whose publish failed (the registry answered 404 for the token).

### Patch Changes

- Updated dependencies [32f6e2b]
  - weftai@0.8.0

## 0.7.0

### Patch Changes

- Updated dependencies [f98ca69]
  - weftai@0.7.0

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

### Patch Changes

- Updated dependencies [d7ad8a4]
  - weftai@0.6.0

## 0.5.2

### Patch Changes

- Updated dependencies [4eaab21]
- Updated dependencies [09413c4]
  - weftai@0.5.2

## 0.5.1

### Patch Changes

- c8b1779: Complete package pages. Every package links its source, home page and issues, lists keywords,
  and ships the licence in its tarball. The READMEs are rewritten: the core quick start runs as
  written and shows its real output, every link works from npm, and each package says how to
  install it and what it offers.
- Updated dependencies [c8b1779]
  - weftai@0.5.1

## 0.5.0

### Patch Changes

- Updated dependencies
  - weftai@0.5.0

## 0.4.0

### Patch Changes

- weftai@0.4.0

## 0.3.0

### Minor Changes

- Re-synced with the Python `weftai` package, which moves to 0.3.0 in the same release.
  `tools/surface.json` records the version both must carry and a test on each side asserts it.

## 0.2.5

### Patch Changes

- Re-synced with the Python `weftai` package. The two are one library with two
  implementations, and they had drifted to npm 0.2.1 against PyPI 0.2.4 with nothing
  comparing them. `tools/surface.json` now records the version both must carry, and a test
  on each side asserts its own packaging against it, so the lines cannot separate unnoticed
  again.

## 0.2.1

### Patch Changes

- 8233fe9: Use the supply-chain domain in the published README examples and in the `CollectionType` doc
  comment, so every shipped example matches the reference domain the test suites use.
- Updated dependencies [8233fe9]
  - weftai@0.2.1

## 0.2.0

### Minor Changes

- 031b2b4: Add wire-format provider families and a model capability catalog, and fold Claude tools into `@weftai/providers/anthropic`.

### Patch Changes

- Updated dependencies [031b2b4]
  - weftai@0.2.0

## 0.1.1

### Patch Changes

- 7940f89: Keep the MCP CLI server running until its client disconnects, and allow custom MCP transports for tests and embedded use.
- Updated dependencies [7940f89]
  - weftai@0.1.1

## 0.1.0

### Minor Changes

- 9b9b491: Initial public API: core runtime, Anthropic and MCP adapters, CLI, and test helpers.

### Patch Changes

- Updated dependencies [9b9b491]
  - weftai@0.1.0
