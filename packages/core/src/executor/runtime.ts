import {
  type ApprovalRequest,
  type ConfirmWrites,
  DECLINED,
  type Decision,
  expired,
  heldReason,
  needsApproval,
  newRequest,
  sameInput,
  waitsReason,
} from "../approval.js";
import {
  LimitExceededError,
  RefResolutionError,
  StepExecutionError,
  WeftaiError,
} from "../errors.js";
import type { Formatter } from "../format/formatter.js";
import { createFormatter } from "../format/formatter.js";
import type { Presentation, RunContext } from "../operation.js";
import { buildRerun, createMemoryPlanStore, type PlanRecord } from "../plan/rerun.js";
import type { ValidatedPlan, ValidatedStep } from "../plan/validate.js";
import { resolveRef } from "../results/resolve.js";
import { createMemoryStore } from "../results/store.js";
import { DEFAULT_SESSION_ID, type StoredResult } from "../results/types.js";
import { formatPath, setAtPath } from "../schema/walk.js";
import { buildTrace } from "../trace.js";
import { normalizeOutput } from "./normalize.js";
import { mapPool } from "./pool.js";
import {
  bindTimeout,
  mergeAbort,
  planTimeoutError,
  stepTimeoutError,
  whenAborted,
} from "./signals.js";
import {
  DEFAULT_LIMITS,
  type ExecutionResult,
  type Runtime,
  type RuntimeHooks,
  type RuntimeOptions,
  type StepResult,
} from "./types.js";

export type {
  ExecuteOptions,
  ExecutionResult,
  FailurePolicy,
  Runtime,
  RuntimeHooks,
  RuntimeLimits,
  RuntimeOptions,
  StepHookInfo,
  StepResult,
  StepStatus,
} from "./types.js";
export { DEFAULT_LIMITS, TRACE_VERSION } from "./types.js";

export function createRuntime<Ctx>(options: RuntimeOptions<Ctx>): Runtime<Ctx> {
  const registry = options.registry;
  const store = options.store ?? createMemoryStore();
  const limits = {
    maxSteps: options.limits?.maxSteps ?? DEFAULT_LIMITS.maxSteps,
    stepTimeoutMs: options.limits?.stepTimeoutMs ?? DEFAULT_LIMITS.stepTimeoutMs,
    planTimeoutMs: options.limits?.planTimeoutMs ?? DEFAULT_LIMITS.planTimeoutMs,
    maxParallel: options.limits?.maxParallel ?? DEFAULT_LIMITS.maxParallel,
  };
  const hooks = options.hooks ?? {};
  const failure = options.failure ?? "continue";
  const formatter = options.formatter ?? createFormatter();
  const plans = options.plans === undefined ? createMemoryPlanStore() : options.plans;

  return {
    registry,
    store,
    async execute(raw, executeOptions) {
      const started = Date.now();
      const sessionId = executeOptions.session?.id ?? DEFAULT_SESSION_ID;
      const scoped =
        executeOptions.include === undefined ? registry : registry.filter(executeOptions.include);
      const validation = buildRerun(raw, scoped, {
        plans,
        store,
        sessionId,
        maxSteps: limits.maxSteps,
        allowWrites: executeOptions.allowWrites,
        decisions: executeOptions.decisions,
      });
      if (!validation.ok) {
        return failedValidation(started, validation.issues, formatter, scoped, executeOptions.ctx);
      }

      const failAbort = new AbortController();
      const planBound = bindTimeout(executeOptions.signal, limits.planTimeoutMs, () =>
        planTimeoutError(limits.planTimeoutMs),
      );
      const plan = mergeAbort([planBound.signal, failAbort.signal]);
      const results = new Map<string, StepResult>();
      const reused = new Set(validation.reused);
      const gate: Gate<typeof executeOptions.ctx> = {
        confirm: executeOptions.confirmWrites ?? options.confirmWrites,
        ttl: options.approvalTtlMs,
        requests: { ...validation.requests },
        decided: { ...validation.decided },
        held: undefined,
      };

      try {
        for (const level of validation.plan.levels) {
          if (plan.signal.aborted) {
            for (const step of remainingSteps(validation.plan, results)) {
              results.set(step.id, skippedResult(step, cancelReason(plan.signal.reason)));
            }
            break;
          }
          const produced = await mapPool(level, limits.maxParallel, async (step) => {
            if (plan.signal.aborted) {
              return skippedResult(step, cancelReason(plan.signal.reason));
            }
            const blocked = skipIfBlocked(step, results);
            if (blocked !== undefined) return blocked;
            // A reused step's result was stored by the earlier run; buildRerun reused it only
            // because it is still there.
            if (reused.has(step.id))
              return reusedResult(step, store.get(sessionId, step.id) as StoredResult);
            const stepArgs: StepRunArgs<typeof executeOptions.ctx> = {
              ctx: executeOptions.ctx,
              sessionId,
              store,
              signal: plan.signal,
              stepTimeoutMs: limits.stepTimeoutMs,
              hooks,
            };
            if (step.operation.effects === "write") {
              const stopped = await approvalGate(step, stepArgs, gate);
              if (stopped !== undefined) return stopped;
            }
            const result = await runStep(step, stepArgs);
            if (result.status === "error" && failure === "abort" && !failAbort.signal.aborted) {
              // An error result always carries its message.
              failAbort.abort(
                new StepExecutionError(step.id, step.operation.name, result.error as string),
              );
            }
            return result;
          });
          for (const result of produced) results.set(result.id, result);
        }
      } finally {
        planBound.dispose();
      }

      // Every step either produced a result or was marked skipped when the plan was cancelled.
      const steps = validation.plan.steps.map((step) => results.get(step.id) as StepResult);
      const ok = steps.every((step) => step.status === "ok");
      const pending = steps.flatMap((step) => (step.approval === undefined ? [] : [step.approval]));
      const record: PlanRecord = {
        steps: validation.steps,
        outcome: Object.fromEntries(steps.map((step) => [step.id, step.status])),
        storedAt: Date.now(),
        ...(Object.keys(gate.requests).length > 0 ? { approvals: gate.requests } : {}),
        ...(Object.keys(gate.decided).length > 0 ? { decided: gate.decided } : {}),
      };
      plans?.set(sessionId, record);
      const durationMs = Date.now() - started;
      const text = formatter.format({
        steps,
        plan: validation.plan,
        registry: scoped,
        ctx: executeOptions.ctx,
      });
      return {
        ok,
        text,
        steps,
        plan: validation.plan,
        issues: undefined,
        durationMs,
        trace: buildTrace({ ok, durationMs, steps, validated: validation.plan, issues: undefined }),
        pending,
        rerun:
          validation.of === undefined
            ? undefined
            : {
                of: validation.of,
                ran: steps.filter((step) => !reused.has(step.id)).map((step) => step.id),
                reused: [...validation.reused],
              },
      };
    },
  };
}

function failedValidation<Ctx>(
  started: number,
  issues: ExecutionResult<Ctx>["issues"],
  formatter: Formatter,
  registry: Runtime<Ctx>["registry"],
  ctx: Ctx,
): ExecutionResult<Ctx> {
  const durationMs = Date.now() - started;
  return {
    ok: false,
    text: formatter.format({ steps: [], issues, plan: undefined, registry, ctx }),
    steps: [],
    plan: undefined,
    issues,
    durationMs,
    trace: buildTrace({ ok: false, durationMs, steps: [], validated: undefined, issues }),
    pending: [],
  };
}

interface StepRunArgs<Ctx> {
  readonly ctx: Ctx;
  readonly sessionId: string;
  readonly store: Runtime<Ctx>["store"];
  readonly signal: AbortSignal;
  readonly stepTimeoutMs: number;
  readonly hooks: RuntimeHooks<Ctx>;
}

async function runStep<Ctx>(step: ValidatedStep<Ctx>, args: StepRunArgs<Ctx>): Promise<StepResult> {
  const startedAt = Date.now();
  const notices: string[] = [];
  let fields: readonly string[] | "all" | undefined;
  const bound = bindTimeout(args.signal, args.stepTimeoutMs, () =>
    stepTimeoutError(step.id, args.stepTimeoutMs),
  );
  try {
    if (args.hooks.beforeStep !== undefined) {
      await args.hooks.beforeStep({ step, ctx: args.ctx, signal: bound.signal });
    }
    const input = resolveInputs(step, args.store, args.sessionId);
    const runContext: RunContext<(typeof step.operation)["input"], Ctx> = {
      input: input as RunContext<(typeof step.operation)["input"], Ctx>["input"],
      ctx: args.ctx,
      signal: bound.signal,
      step: { id: step.id, operation: step.operation.name },
      notice: (message) => {
        notices.push(message);
      },
      showFields: (names) => {
        fields = names === "all" ? "all" : Object.freeze([...names]);
      },
    };
    const raw = await Promise.race([
      Promise.resolve(step.operation.run(runContext)),
      whenAborted(bound.signal).then((reason) => {
        throw wrapAbort(step, reason);
      }),
    ]);
    if (bound.signal.aborted) throw wrapAbort(step, bound.signal.reason);
    const normalized = normalizeOutput(step.operation as never, raw, step.id);
    const stored = toStored(step, normalized, notices, startedAt);
    const set = args.store.set(args.sessionId, stored);
    if (set.replaced) notices.push(`Reusing step id '${step.id}' replaced the previous result.`);
    for (const id of set.evicted) {
      notices.push(
        set.cap === undefined
          ? `Dropped stored result '${id}' (oldest in this session) to stay within the session's result cap.`
          : `Dropped stored result '${id}' (oldest in this session) because the session already holds ${set.cap} results.`,
      );
    }
    if (set.replaced || set.evicted.length > 0) {
      args.store.set(args.sessionId, { ...stored, notices: [...notices] });
    }
    const result = okResult(step, normalized, notices, startedAt, set.replaced, fields);
    if (args.hooks.afterStep !== undefined) {
      await args.hooks.afterStep({ step, ctx: args.ctx, signal: bound.signal, result });
    }
    return result;
  } catch (error) {
    if (args.hooks.onStepError !== undefined) {
      try {
        await args.hooks.onStepError({ step, ctx: args.ctx, signal: bound.signal, error });
      } catch {
        // A hook failure must not hide the original step error.
      }
    }
    return errorResult(step, error, notices, startedAt);
  } finally {
    bound.dispose();
  }
}

function resolveInputs<Ctx>(
  step: ValidatedStep<Ctx>,
  store: Runtime<Ctx>["store"],
  sessionId: string,
): unknown {
  let input = step.input;
  for (const ref of step.refs) {
    const stored = store.get(sessionId, ref.ref.id);
    if (stored === undefined) {
      throw new RefResolutionError(
        ref.site.text,
        `${formatPath(ref.site.path)} references '${ref.site.text}', but that result is no longer stored.`,
        step.id,
      );
    }
    input = setAtPath(input, ref.site.path, resolveRef(stored, ref.ref, step.id));
  }
  return input;
}

function toStored<Ctx>(
  step: ValidatedStep<Ctx>,
  normalized: ReturnType<typeof normalizeOutput>,
  notices: readonly string[],
  startedAt: number,
): StoredResult {
  return {
    id: step.id,
    operation: step.operation.name,
    kind: normalized.kind,
    type: normalized.type,
    data: normalized.data,
    items: normalized.items,
    count: normalized.count,
    notices,
    storedAt: startedAt,
  };
}

function okResult<Ctx>(
  step: ValidatedStep<Ctx>,
  normalized: ReturnType<typeof normalizeOutput>,
  notices: readonly string[],
  startedAt: number,
  replaced: boolean,
  fields: readonly string[] | "all" | undefined,
): StepResult {
  return {
    id: step.id,
    operation: step.operation.name,
    status: "ok",
    kind: normalized.kind,
    type: normalized.type,
    count: normalized.count,
    data: normalized.data,
    items: normalized.items,
    notices: Object.freeze([...notices]),
    fields,
    error: undefined,
    skippedBecause: undefined,
    durationMs: Date.now() - startedAt,
    startedAt,
    referenced: step.referenced,
    present: inferredPresent(step),
    replaced,
    note: step.note,
  };
}

/** A rerun step whose earlier result stands: reported as it was stored, and not run. */
function reusedResult<Ctx>(step: ValidatedStep<Ctx>, stored: StoredResult): StepResult {
  return {
    id: step.id,
    operation: step.operation.name,
    status: "ok",
    kind: stored.kind,
    type: stored.type,
    count: stored.count,
    data: stored.data,
    items: stored.items,
    notices: Object.freeze([...stored.notices]),
    fields: undefined,
    error: undefined,
    skippedBecause: undefined,
    durationMs: 0,
    startedAt: stored.storedAt,
    referenced: step.referenced,
    present: inferredPresent(step),
    replaced: false,
    note: step.note,
    reused: true,
  };
}

function errorResult<Ctx>(
  step: ValidatedStep<Ctx>,
  error: unknown,
  notices: readonly string[],
  startedAt: number,
): StepResult {
  return {
    id: step.id,
    operation: step.operation.name,
    status: "error",
    kind: undefined,
    type: undefined,
    count: undefined,
    data: undefined,
    items: undefined,
    notices: Object.freeze([...notices]),
    fields: undefined,
    error: executionMessage(step.id, step.operation.name, error),
    skippedBecause: undefined,
    durationMs: Date.now() - startedAt,
    startedAt,
    referenced: step.referenced,
    present: inferredPresent(step),
    replaced: false,
    note: step.note,
  };
}

function skippedResult<Ctx>(step: ValidatedStep<Ctx>, reason: string): StepResult {
  const startedAt = Date.now();
  return {
    id: step.id,
    operation: step.operation.name,
    status: "skipped",
    kind: undefined,
    type: undefined,
    count: undefined,
    data: undefined,
    items: undefined,
    notices: [],
    fields: undefined,
    error: undefined,
    skippedBecause: reason,
    durationMs: 0,
    startedAt,
    referenced: step.referenced,
    present: inferredPresent(step),
    replaced: false,
    note: step.note,
  };
}

function inferredPresent<Ctx>(step: ValidatedStep<Ctx>): Presentation {
  if (step.present !== "auto") return step.present;
  return step.referenced ? "preview" : "full";
}

function skipIfBlocked<Ctx>(
  step: ValidatedStep<Ctx>,
  results: ReadonlyMap<string, StepResult>,
): StepResult | undefined {
  for (const id of step.dependencies) {
    // Dependencies run in earlier levels, so every one has a result by now.
    const dependency = results.get(id) as StepResult;
    if (dependency.status === "error") {
      return skippedResult(step, `Skipped because step '${id}' failed.`);
    }
    if (dependency.status === "skipped") {
      return skippedResult(step, `Skipped because step '${id}' was skipped.`);
    }
    if (dependency.status === "waiting") return skippedResult(step, waitsReason(id));
  }
  return undefined;
}

/**
 * One execution's approval state: what asks, what was asked and decided, and the first write that
 * is waiting, which holds every write after it.
 */
interface Gate<Ctx> {
  readonly confirm: ConfirmWrites<Ctx> | undefined;
  readonly ttl: number | undefined;
  readonly requests: Record<string, ApprovalRequest>;
  readonly decided: Record<string, Decision>;
  held: string | undefined;
}

/**
 * The result for a write that does not run now: held behind a waiting write, declined, or waiting
 * for the person. `undefined` when it runs.
 */
async function approvalGate<Ctx>(
  step: ValidatedStep<Ctx>,
  args: StepRunArgs<Ctx>,
  gate: Gate<Ctx>,
): Promise<StepResult | undefined> {
  if (gate.held !== undefined) return skippedResult(step, heldReason(gate.held));
  const decision = gate.decided[step.id];
  if (decision === "decline") return skippedResult(step, DECLINED);
  let input: unknown;
  try {
    input = resolveInputs(step, args.store, args.sessionId);
  } catch {
    return undefined; // runStep reports the same failure, through the hooks
  }
  let request: ApprovalRequest | undefined = gate.requests[step.id];
  const notices: string[] = [];
  if (decision === "approve" && request !== undefined) {
    if (sameInput(input, request.input)) return undefined;
    notices.push("Its input changed since it was approved, so it asks again.");
    delete gate.decided[step.id];
    request = undefined;
  } else if (!needsApproval(step, input, args.ctx, gate.confirm)) {
    return undefined;
  }
  if (request === undefined || !sameInput(input, request.input) || expired(request)) {
    const made = newRequest(step, input, Date.now(), gate.ttl);
    const preview = await describePreview(step, args, input, notices);
    request = preview === NO_PREVIEW ? made : { ...made, preview };
  }
  gate.requests[step.id] = request;
  gate.held = step.id;
  const result = waitingResult(step, request, notices);
  if (args.hooks.onStepWaiting !== undefined) {
    try {
      await args.hooks.onStepWaiting({ step, ctx: args.ctx, signal: args.signal, result });
    } catch {
      // A hook failure must not stop the request reaching the person.
    }
  }
  return result;
}

const NO_PREVIEW = Symbol("no preview");

/**
 * What the operation says this write would do, or `NO_PREVIEW`. A preview that fails leaves a
 * notice and the request without one: the person can still decide.
 */
async function describePreview<Ctx>(
  step: ValidatedStep<Ctx>,
  args: StepRunArgs<Ctx>,
  input: unknown,
  notices: string[],
): Promise<unknown> {
  const describe = step.operation.preview;
  if (describe === undefined) return NO_PREVIEW;
  const bound = bindTimeout(args.signal, args.stepTimeoutMs, () =>
    stepTimeoutError(step.id, args.stepTimeoutMs),
  );
  try {
    const runContext: RunContext<(typeof step.operation)["input"], Ctx> = {
      input: input as RunContext<(typeof step.operation)["input"], Ctx>["input"],
      ctx: args.ctx,
      signal: bound.signal,
      step: { id: step.id, operation: step.operation.name },
      notice: (message) => {
        notices.push(message);
      },
      showFields: () => {},
    };
    return await Promise.race([
      Promise.resolve(describe(runContext)),
      whenAborted(bound.signal).then((reason) => {
        throw wrapAbort(step, reason);
      }),
    ]);
  } catch (error) {
    notices.push(
      `The preview could not be made: ${executionMessage(step.id, step.operation.name, error)}`,
    );
    return NO_PREVIEW;
  } finally {
    bound.dispose();
  }
}

function waitingResult<Ctx>(
  step: ValidatedStep<Ctx>,
  request: ApprovalRequest,
  notices: readonly string[],
): StepResult {
  return {
    id: step.id,
    operation: step.operation.name,
    status: "waiting",
    kind: undefined,
    type: undefined,
    count: undefined,
    data: undefined,
    items: undefined,
    notices: Object.freeze([...notices]),
    fields: undefined,
    error: undefined,
    skippedBecause: undefined,
    durationMs: 0,
    startedAt: request.requestedAt,
    referenced: step.referenced,
    present: inferredPresent(step),
    replaced: false,
    note: step.note,
    approval: request,
  };
}

function remainingSteps<Ctx>(
  plan: ValidatedPlan<Ctx>,
  results: ReadonlyMap<string, StepResult>,
): ValidatedStep<Ctx>[] {
  return plan.steps.filter((step) => !results.has(step.id));
}

function cancelReason(reason: unknown): string {
  if (reason instanceof LimitExceededError) return reason.message;
  return "Skipped because the plan was cancelled.";
}

function wrapAbort<Ctx>(step: ValidatedStep<Ctx>, reason: unknown): Error {
  if (reason instanceof Error) return reason;
  return new StepExecutionError(step.id, step.operation.name, `Step '${step.id}' was cancelled.`);
}

function executionMessage(stepId: string, operation: string, error: unknown): string {
  if (error instanceof LimitExceededError) return error.message;
  if (error instanceof RefResolutionError) return error.message;
  if (error instanceof WeftaiError) return error.message;
  if (isAbortLike(error)) return `Step '${stepId}' was cancelled.`;
  if (error instanceof Error && error.message.length > 0) {
    return `Step '${stepId}' failed while running '${operation}': ${error.message}`;
  }
  return `Step '${stepId}' failed while running '${operation}'.`;
}

function isAbortLike(error: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" &&
      error instanceof DOMException &&
      error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}
