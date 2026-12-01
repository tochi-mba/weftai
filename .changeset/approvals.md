---
"weftai": minor
"@weftai/mcp": minor
"@weftai/cli": minor
"@weftai/testing": minor
---

A write may wait for a person (ADR-0016 in the Python line): operations declare `approval` (`"always"`, `"never"` or a function) and an optional read-only `preview`, and the runtime's `confirmWrites` covers the rest. A waiting write ends with the new status `waiting` and an `ApprovalRequest` in `pending`; steps that read it are skipped and later writes are held. The host resumes the kept plan with `rerun` and `decisions`. New: `onStepWaiting`, `approvalTtlMs`, five `approval.*` issue codes, `pending` on bound tool results, and `toBeWaiting` / `decide` in `@weftai/testing`. The MCP server no longer reports a waiting run as an error, and the CLI prints `waiting`. npm skips 0.7.0, whose publish failed (the registry answered 404 for the token).
