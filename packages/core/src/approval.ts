/**
 * Approvals: a write that waits for a person (ADR-0016 in the Python line).
 *
 * A write step may need a person's yes before it runs. When it does, the runtime does not run it:
 * the step ends `waiting` with an `ApprovalRequest` the host shows the person, steps that read it
 * are skipped, and later writes are held so writes still happen in the order they were written. A
 * chat turn ends long before anyone answers, so nothing here waits in-process: the plan is kept
 * (`PlanStore`), and the host resumes it later by rerunning it with the person's decisions.
 *
 * Which writes ask: an operation's own `approval` (`"always"`, `"never"`, or a function of the
 * step's resolved input and the context); otherwise the runtime's `confirmWrites` (`true` for
 * every write, or a function of the step). Absent or `false`, no write asks.
 */

import type { ValidatedStep } from "./plan/validate.js";

export type ApprovalMode = "always" | "never";
export type Decision = "approve" | "decline";

/** Why a declined write did not run, as the step's `skippedBecause`. */
export const DECLINED = "Declined by the person.";
/** The line the model reads under a waiting step, so it never says the write was done. */
export const WAITING_NOTE = "Nothing in this step has happened yet; the person decides.";

/** What an operation's `approval` function is given to decide whether this run asks. */
export interface ApprovalCheck<Ctx = unknown> {
  /** The step's input with every reference resolved, as the handler would receive it. */
  readonly input: unknown;
  readonly ctx: Ctx;
}

export type ApprovalRule<Ctx = unknown> = ApprovalMode | ((check: ApprovalCheck<Ctx>) => boolean);
export type ConfirmWrites<Ctx = unknown> = boolean | ((step: ValidatedStep<Ctx>) => boolean);

/** One write waiting for a person: what a host shows them and keeps until they answer. */
export interface ApprovalRequest {
  /** Unique to this request. The host passes it back in `decisions` with the answer. */
  readonly id: string;
  readonly stepId: string;
  readonly operation: string;
  /**
   * The resolved input the write will run with once approved, as JSON (`jsonSafe`): a host can
   * store it, show it, and send it back unchanged.
   */
  readonly input: unknown;
  /** When the step first asked, in milliseconds since the epoch. */
  readonly requestedAt: number;
  /** The step's note from the plan, written for a person, when it had one. */
  readonly note?: string | undefined;
  /** What the operation's `preview` said this write would do, when it has one and it worked. */
  readonly preview?: unknown;
  /** After this, approving it is refused (`approval.expired`); with `approvalTtlMs` only. */
  readonly expiresAt?: number | undefined;
}

/** Whether this write asks a person before it runs. Reads never ask. */
export function needsApproval<Ctx>(
  step: ValidatedStep<Ctx>,
  input: unknown,
  ctx: Ctx,
  confirm: ConfirmWrites<Ctx> | undefined,
): boolean {
  if (step.operation.effects !== "write") return false;
  const rule = step.operation.approval;
  if (rule === "always") return true;
  if (rule === "never") return false;
  if (rule !== undefined) return Boolean(rule({ input, ctx }));
  if (typeof confirm === "function") return Boolean(confirm(step));
  return confirm === true;
}

export function newRequest<Ctx>(
  step: ValidatedStep<Ctx>,
  input: unknown,
  nowMs: number,
  ttlMs: number | undefined,
): ApprovalRequest {
  return {
    id: globalThis.crypto.randomUUID().replaceAll("-", ""),
    stepId: step.id,
    operation: step.operation.name,
    input: jsonSafe(input),
    requestedAt: nowMs,
    ...(step.note === undefined ? {} : { note: step.note }),
    ...(ttlMs === undefined ? {} : { expiresAt: Math.floor(nowMs + ttlMs) }),
  };
}

/**
 * Whether a step's resolved input is still what the person approved (`approved` is a request's
 * `input`), compared as canonical JSON.
 */
export function sameInput(resolved: unknown, approved: unknown): boolean {
  return canonical(jsonSafe(resolved)) === canonical(approved);
}

/**
 * A resolved input as plain JSON: a referenced collection becomes its type, count and items;
 * anything else JSON cannot hold becomes its text.
 */
export function jsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (typeof value === "object") {
    if (isCollection(value)) {
      return { type: value.type, count: value.count, items: value.items.map(jsonSafe) };
    }
    if (value.constructor === Object || Object.getPrototypeOf(value) === null) {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, child]) => [
          key,
          jsonSafe(child),
        ]),
      );
    }
  }
  return String(value);
}

function isCollection(
  value: object,
): value is { type: string; count: number; items: readonly unknown[] } {
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.type === "string" &&
    typeof candidate.count === "number" &&
    Array.isArray(candidate.items) &&
    Object.keys(candidate).length === 3
  );
}

function canonical(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

/** Why a step that reads a waiting write did not run. */
export function waitsReason(stepId: string): string {
  return `Skipped because step '${stepId}' is waiting for approval.`;
}

/** Why a write written after a waiting write did not run: writes keep their order. */
export function heldReason(stepId: string): string {
  return `Held until step '${stepId}' is approved or declined; writes run in order.`;
}

export function expired(request: ApprovalRequest, nowMs: number = Date.now()): boolean {
  return request.expiresAt !== undefined && nowMs >= request.expiresAt;
}
