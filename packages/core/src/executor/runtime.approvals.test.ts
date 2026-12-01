import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type ApprovalRequest, expired, jsonSafe, needsApproval, sameInput } from "../approval.js";
import { DefinitionError } from "../errors.js";
import { defineOperationFor } from "../operation.js";
import type { ValidatedStep } from "../plan/validate.js";
import { createRegistry } from "../registry.js";
import { createMemoryStore } from "../results/store.js";
import { ref } from "../schema/ref.js";
import { collection, makeCollection, value } from "../schema/types.js";
import { createRuntime } from "./runtime.js";
import type { ExecutionResult } from "./types.js";

const Node = z.object({ id: z.string(), label: z.string() });
const Nodes = collection("nodes", Node, { label: (n) => n.label, key: (n) => n.id });
type Ctx = { readonly calls: string[] };
const define = defineOperationFor<Ctx>();

const find = define({
  name: "nodes.find",
  description: "Find nodes.",
  input: z.object({ q: z.string().default("") }),
  output: Nodes,
  run: ({ input, ctx }) => {
    ctx.calls.push(`find:${input.q}`);
    if (input.q === "few") return [{ id: "1", label: "A" }];
    return [
      { id: "1", label: "A" },
      { id: "2", label: "B" },
    ];
  },
});
const save = define({
  name: "nodes.save",
  description: "Save nodes.",
  effects: "write",
  input: z.object({ nodes: ref(Nodes) }),
  output: Nodes,
  run: ({ input, ctx }) => {
    ctx.calls.push(`save:${input.nodes.count}`);
    return [...input.nodes.items];
  },
  preview: ({ input }) => ({ would_save: input.nodes.count }),
});
const tag = define({
  name: "nodes.tag",
  description: "Tag everything.",
  effects: "write",
  input: z.object({ label: z.string() }),
  output: value(z.object({ saved: z.number() })),
  run: ({ input, ctx }) => {
    ctx.calls.push(`tag:${input.label}`);
    return { saved: 1 };
  },
});
const echo = define({
  name: "nodes.echo",
  description: "Count saved nodes.",
  input: z.object({ nodes: ref(Nodes) }),
  output: value(z.object({ saved: z.number() })),
  run: ({ input, ctx }) => {
    ctx.calls.push("count");
    return { saved: input.nodes.count };
  },
});
const registry = createRegistry({ operations: [find, save, tag, echo] });

const PLAN = {
  steps: [
    { id: "a", op: "nodes.find", input: { q: "x" } },
    { id: "s", op: "nodes.save", input: { nodes: "$a" }, note: "Save the nodes." },
    { id: "e", op: "nodes.echo", input: { nodes: "$s" } },
    { id: "t", op: "nodes.tag", input: { label: "new" } },
    { id: "r", op: "nodes.find", input: { q: "after" } },
  ],
};

const statuses = (result: ExecutionResult<Ctx>) =>
  result.steps.map((step) => [step.id, step.status]);
const byId = (result: ExecutionResult<Ctx>) =>
  Object.fromEntries(result.steps.map((step) => [step.id, step]));
const first = (result: ExecutionResult<Ctx>): ApprovalRequest =>
  result.pending[0] as ApprovalRequest;

describe("approvals (ADR-0016)", () => {
  it("a write that asks waits, and what reads it is skipped", async () => {
    const waited: string[] = [];
    const runtime = createRuntime({
      registry,
      confirmWrites: true,
      hooks: { onStepWaiting: ({ step }) => void waited.push(step.id) },
    });
    const ctx: Ctx = { calls: [] };
    const result = await runtime.execute(PLAN, { ctx });
    expect(result.ok).toBe(false);
    expect(statuses(result)).toEqual([
      ["a", "ok"],
      ["s", "waiting"],
      ["e", "skipped"],
      ["t", "skipped"],
      ["r", "ok"],
    ]);
    expect(ctx.calls).toEqual(["find:x", "find:after"]);
    expect(waited).toEqual(["s"]);
    const request = first(result);
    expect(result.pending).toHaveLength(1);
    expect(request.stepId).toBe("s");
    expect(request.operation).toBe("nodes.save");
    expect(request.note).toBe("Save the nodes.");
    expect(request.preview).toEqual({ would_save: 2 });
    expect((request.input as { nodes: { count: number } }).nodes.count).toBe(2);
    expect(request.expiresAt).toBeUndefined();
    const steps = byId(result);
    expect(steps.e?.skippedBecause).toBe("Skipped because step 's' is waiting for approval.");
    expect(steps.t?.skippedBecause).toBe(
      "Held until step 's' is approved or declined; writes run in order.",
    );
    expect(result.text).toContain(
      "s: waiting for approval\n  Save the nodes.\n  Nothing in this step has happened yet; the person decides.",
    );
    expect(result.trace.steps.find((step) => step.id === "s")?.status).toBe("waiting");
  });

  it("approving runs the write once, then the held write asks in turn", async () => {
    const runtime = createRuntime({ registry, confirmWrites: true });
    const ctx: Ctx = { calls: [] };
    const asked = first(await runtime.execute(PLAN, { ctx })).id;
    ctx.calls.length = 0;
    const second = await runtime.execute(
      { rerun: "s", steps: [] },
      { ctx, decisions: { [asked]: "approve" } },
    );
    expect(statuses(second)).toEqual([
      ["a", "ok"],
      ["s", "ok"],
      ["e", "ok"],
      ["t", "waiting"],
      ["r", "ok"],
    ]);
    expect(ctx.calls).toEqual(["save:2", "count"]);
    const held = first(second);
    expect(held.stepId).toBe("t");
    expect("preview" in held).toBe(false);
    ctx.calls.length = 0;
    const third = await runtime.execute(
      { rerun: "t", steps: [] },
      { ctx, decisions: { [held.id]: "approve" } },
    );
    expect(third.ok).toBe(true);
    expect(third.pending).toEqual([]);
    expect(ctx.calls).toEqual(["tag:new"]);
  });

  it("declining skips the write, and it stays declined", async () => {
    const runtime = createRuntime({ registry, confirmWrites: true });
    const ctx: Ctx = { calls: [] };
    const asked = first(await runtime.execute(PLAN, { ctx })).id;
    const second = await runtime.execute(
      { rerun: "s", steps: [] },
      { ctx, decisions: { [asked]: "decline" } },
    );
    const steps = byId(second);
    expect(steps.s?.status).toBe("skipped");
    expect(steps.s?.skippedBecause).toBe("Declined by the person.");
    expect(steps.e?.skippedBecause).toBe("Skipped because step 's' was skipped.");
    // a declined write does not hold the writes after it
    expect(steps.t?.status).toBe("waiting");
    const third = await runtime.execute({ rerun: "s", steps: [] }, { ctx });
    expect(byId(third).s?.status).toBe("skipped");
    expect(third.pending.map((request) => request.stepId)).toEqual(["t"]);
  });

  it("with no decision, the same request keeps waiting", async () => {
    const runtime = createRuntime({ registry, confirmWrites: true });
    const ctx: Ctx = { calls: [] };
    const before = first(await runtime.execute(PLAN, { ctx }));
    const again = await runtime.execute({ rerun: "s", steps: [] }, { ctx });
    expect(first(again).id).toBe(before.id);
  });

  it("an approved write whose input changed asks again", async () => {
    const runtime = createRuntime({ registry, confirmWrites: true });
    const ctx: Ctx = { calls: [] };
    const asked = first(await runtime.execute(PLAN, { ctx })).id;
    const changed = { id: "a", op: "nodes.find", input: { q: "few" } };
    const second = await runtime.execute(
      { rerun: "a", steps: [changed] },
      { ctx, decisions: { [asked]: "approve" } },
    );
    const step = byId(second).s;
    expect(step?.status).toBe("waiting");
    expect(step?.notices).toEqual(["Its input changed since it was approved, so it asks again."]);
    expect(first(second).id).not.toBe(asked);
    expect(first(second).preview).toEqual({ would_save: 1 });
  });

  it("a waiting write whose input changed asks with a new request", async () => {
    const runtime = createRuntime({ registry, confirmWrites: true });
    const ctx: Ctx = { calls: [] };
    const before = first(await runtime.execute(PLAN, { ctx }));
    const changed = { id: "a", op: "nodes.find", input: { q: "few" } };
    const second = await runtime.execute({ rerun: "a", steps: [changed] }, { ctx });
    expect(first(second).id).not.toBe(before.id);
    expect((first(second).input as { nodes: { count: number } }).nodes.count).toBe(1);
  });

  it("a changed write loses its request and decision", async () => {
    const runtime = createRuntime({ registry, confirmWrites: true });
    const ctx: Ctx = { calls: [] };
    const asked = first(await runtime.execute(PLAN, { ctx })).id;
    const declined = await runtime.execute(
      { rerun: "s", steps: [] },
      { ctx, decisions: { [asked]: "decline" } },
    );
    expect(declined.steps[1]?.status).toBe("skipped");
    const renamed = { id: "s", op: "nodes.save", input: { nodes: "$a" } };
    const again = await runtime.execute({ rerun: "s", steps: [renamed] }, { ctx });
    expect(again.steps[1]?.status).toBe("waiting");
  });

  it("operations decide for themselves", async () => {
    const keep = (
      label: string,
      approval: "always" | "never" | ((c: { input: unknown }) => boolean),
    ) =>
      define({
        name: `nodes.${label}`,
        description: "Keeps.",
        effects: "write",
        input: z.object({ label: z.string() }),
        output: value(z.object({ saved: z.number() })),
        run: () => ({ saved: 1 }),
        approval,
      });
    const own = createRegistry({
      operations: [
        keep("always", "always"),
        keep("never", "never"),
        keep("big", ({ input }) => (input as { label: string }).label === "BIG"),
      ],
    });
    const plan = {
      steps: [
        { id: "n", op: "nodes.never", input: { label: "n" } },
        { id: "b", op: "nodes.big", input: { label: "small" } },
        { id: "w", op: "nodes.always", input: { label: "w" } },
      ],
    };
    const asking = createRuntime({ registry: own, confirmWrites: true });
    expect(statuses(await asking.execute(plan, { ctx: { calls: [] } }))).toEqual([
      ["n", "ok"],
      ["b", "ok"],
      ["w", "waiting"],
    ]);
    expect(own.describe()).toContain("waits for the person to approve it");
    const quiet = createRuntime({ registry: own });
    const big = { steps: [{ id: "b", op: "nodes.big", input: { label: "BIG" } }] };
    expect((await quiet.execute(big, { ctx: { calls: [] } })).steps[0]?.status).toBe("waiting");
  });

  it("confirmWrites may be a function, and a call may override it", async () => {
    const picky = createRuntime({
      registry,
      confirmWrites: (step) => step.operation.name === "nodes.tag",
    });
    const ctx: Ctx = { calls: [] };
    const result = await picky.execute(PLAN, { ctx });
    expect(result.pending.map((request) => request.stepId)).toEqual(["t"]);
    expect((await picky.execute(PLAN, { ctx, confirmWrites: false })).ok).toBe(true);
    expect((await createRuntime({ registry }).execute(PLAN, { ctx })).pending).toEqual([]);
  });

  it("a preview may be async, and may fail without stopping the request", async () => {
    const spec = {
      description: "Keeps.",
      effects: "write" as const,
      input: z.object({ label: z.string() }),
      output: value(z.object({ saved: z.number() })),
      run: () => ({ saved: 1 }),
    };
    const slow = define({
      ...spec,
      name: "nodes.slow",
      preview: async ({ input, notice, showFields }) => {
        notice("previewed");
        showFields(["label"]); // a preview shows no fields of its own; this changes nothing
        return { label: input.label };
      },
    });
    const broken = define({
      ...spec,
      name: "nodes.broken",
      preview: () => {
        throw new Error("no idea");
      },
    });
    const runtime = createRuntime({
      registry: createRegistry({ operations: [slow, broken] }),
      confirmWrites: true,
    });
    const one = await runtime.execute(
      { steps: [{ id: "x", op: "nodes.slow", input: { label: "hi" } }] },
      { ctx: { calls: [] } },
    );
    expect(first(one).preview).toEqual({ label: "hi" });
    expect(one.steps[0]?.notices).toEqual(["previewed"]);
    const two = await runtime.execute(
      { steps: [{ id: "y", op: "nodes.broken", input: { label: "hi" } }] },
      { ctx: { calls: [] } },
    );
    expect("preview" in first(two)).toBe(false);
    expect(two.steps[0]?.notices).toEqual([
      "The preview could not be made: Step 'y' failed while running 'nodes.broken': no idea",
    ]);
    expect(two.text).toContain("'nodes.broken' waits for the person to approve it.");
  });

  it("an approval expires", async () => {
    const runtime = createRuntime({ registry, confirmWrites: true, approvalTtlMs: 1 });
    const ctx: Ctx = { calls: [] };
    const request = first(await runtime.execute(PLAN, { ctx }));
    expect(request.expiresAt).toBe(request.requestedAt + 1);
    await new Promise((done) => setTimeout(done, 10));
    const refused = await runtime.execute(
      { rerun: "s", steps: [] },
      { ctx, decisions: { [request.id]: "approve" } },
    );
    expect(refused.issues).toEqual([
      {
        code: "approval.expired",
        stepId: "s",
        message: "The approval for step 's' expired, so it did not run.",
        hint: "Rerun the plan without a decision to ask the person again.",
      },
    ]);
    const askedAgain = await runtime.execute({ rerun: "s", steps: [] }, { ctx });
    expect(first(askedAgain).id).not.toBe(request.id);
  });

  it("decisions that do not fit are refused in words", async () => {
    const runtime = createRuntime({ registry, confirmWrites: true });
    const ctx: Ctx = { calls: [] };
    const asked = first(await runtime.execute(PLAN, { ctx })).id;
    const unknown = await runtime.execute(
      { rerun: "s", steps: [] },
      { ctx, decisions: { nope: "approve" } },
    );
    expect(unknown.issues).toEqual([
      {
        code: "approval.unknown",
        message: "No step of this plan asked for approval 'nope'.",
        hint: "Pass the id of an approval request from this plan's pending list.",
      },
    ]);
    for (const [given, shown] of [
      ["maybe", "'maybe'"],
      [null, "null"],
      [true, "true"],
      [3.5, "3.5"],
    ] as const) {
      const wrong = await runtime.execute(
        { rerun: "s", steps: [] },
        { ctx, decisions: { [asked]: given as never } },
      );
      expect(wrong.issues?.[0]?.code).toBe("approval.invalid_decision");
      expect(wrong.issues?.[0]?.message).toBe(
        `The decision for step 's' must be 'approve' or 'decline', not ${shown}.`,
      );
    }
    const fresh = await runtime.execute(PLAN, { ctx, decisions: { [asked]: "approve" } });
    expect(fresh.issues?.[0]?.code).toBe("approval.no_rerun");
    const done = await runtime.execute(
      { rerun: "s", steps: [] },
      { ctx, decisions: { [asked]: "approve" } },
    );
    expect(done.steps[1]?.status).toBe("ok");
    const twice = await runtime.execute(
      { rerun: "s", steps: [] },
      { ctx, decisions: { [asked]: "approve" } },
    );
    expect(twice.issues).toEqual([
      {
        code: "approval.not_waiting",
        stepId: "s",
        message: "Step 's' is not waiting for approval any more.",
        hint: "Its approval was already decided; nothing was run again.",
      },
    ]);
  });

  it("a write whose input cannot be read fails as it did", async () => {
    const runtime = createRuntime({ registry, confirmWrites: true });
    const ctx: Ctx = { calls: [] };
    await runtime.execute(PLAN, { ctx });
    runtime.store.clear("default");
    // `a` is gone, so the rerun runs it again and `s` reads the fresh result
    const again = await runtime.execute({ rerun: "s", steps: [] }, { ctx });
    expect(byId(again).s?.status).toBe("waiting");
  });

  it("a preview that takes too long is left out, and the request still waits", async () => {
    const stuck = define({
      name: "nodes.stuck",
      description: "Keeps.",
      effects: "write",
      input: z.object({}),
      output: value(z.object({ saved: z.number() })),
      run: () => ({ saved: 1 }),
      preview: () => new Promise(() => {}),
    });
    const runtime = createRuntime({
      registry: createRegistry({ operations: [stuck] }),
      confirmWrites: true,
      limits: { stepTimeoutMs: 5 },
    });
    const result = await runtime.execute(
      { steps: [{ id: "z", op: "nodes.stuck" }] },
      { ctx: { calls: [] } },
    );
    expect(result.steps[0]?.status).toBe("waiting");
    expect(result.steps[0]?.notices).toEqual([
      "The preview could not be made: Step 'z' timed out after 5ms. Narrow the query or raise the step timeout.",
    ]);
  });

  it("a write whose referenced result is gone fails, and asks nothing", async () => {
    const runtime = createRuntime({
      registry,
      confirmWrites: true,
      store: createMemoryStore({ maxResults: 1 }),
    });
    const plan = {
      steps: [
        { id: "a", op: "nodes.find", input: { q: "x" } },
        { id: "b", op: "nodes.find", input: { q: "y" } },
        { id: "s", op: "nodes.save", input: { nodes: "$a" } },
      ],
    };
    const result = await runtime.execute(plan, { ctx: { calls: [] } });
    expect(byId(result).s?.status).toBe("error");
    expect(result.pending).toEqual([]);
  });

  it("a waiting hook that throws does not stop the request", async () => {
    const runtime = createRuntime({
      registry,
      confirmWrites: true,
      hooks: {
        onStepWaiting: () => {
          throw new Error("hook");
        },
      },
    });
    const result = await runtime.execute(PLAN, { ctx: { calls: [] } });
    expect(result.pending.map((request) => request.stepId)).toEqual(["s"]);
  });

  it("reads cannot declare approval or preview", () => {
    const spec = {
      name: "nodes.peek",
      description: "Peek.",
      input: z.object({}),
      output: Nodes,
      run: () => [],
    };
    expect(() => define({ ...spec, approval: "always" })).toThrow(DefinitionError);
    expect(() => define({ ...spec, approval: "always" })).toThrow(
      "is a read but declares approval",
    );
    expect(() => define({ ...spec, preview: () => undefined })).toThrow(
      "is a read but declares preview",
    );
    expect(() => define({ ...spec, effects: "write", approval: "sometimes" as never })).toThrow(
      "approval must be 'always', 'never' or a function",
    );
    expect(() => define({ ...spec, effects: "write", preview: "nope" as never })).toThrow(
      "preview must be a function",
    );
  });

  it("inputs become plain JSON for the request", () => {
    const nodes = makeCollection("nodes", [{ id: "1" }]);
    class Point {
      constructor(readonly x: number) {}
    }
    expect(
      jsonSafe({
        nodes,
        list: [1, null, 2.5, true, undefined],
        point: new Point(1),
        infinite: Number.POSITIVE_INFINITY,
      }),
    ).toEqual({
      nodes: { type: "nodes", count: 1, items: [{ id: "1" }] },
      list: [1, null, 2.5, true, null],
      point: "[object Object]",
      infinite: "Infinity",
    });
    expect(jsonSafe(Object.create(null))).toEqual({});
    expect(jsonSafe(10n)).toBe("10");
    expect(sameInput({ b: 1, a: [nodes] }, jsonSafe({ a: [nodes], b: 1 }))).toBe(true);
  });

  it("reads never ask, and a request without expiry never expires", () => {
    const readStep = { operation: { effects: "read" } } as unknown as ValidatedStep<Ctx>;
    expect(needsApproval(readStep, {}, { calls: [] }, true)).toBe(false);
    const request: ApprovalRequest = {
      id: "x",
      stepId: "s",
      operation: "o",
      input: {},
      requestedAt: 0,
    };
    expect(expired(request)).toBe(false);
    expect(expired({ ...request, expiresAt: 5 }, 10)).toBe(true);
    expect(expired({ ...request, expiresAt: 5 }, 4)).toBe(false);
  });
});
