import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  type AnyOperation,
  PlanSchema,
  parseRef,
  type Runtime,
  resolveRef,
  VERSION,
  z,
} from "weftai";
import { bindTool } from "weftai/adapter";

export interface McpServerOptions<Ctx> {
  readonly name: string;
  readonly version?: string | undefined;
  readonly ctx: Ctx | (() => Ctx | Promise<Ctx>);
  readonly session?: { readonly id: string } | undefined;
  readonly include?: ((operation: AnyOperation<Ctx>) => boolean) | undefined;
  readonly allowWrites?: boolean | undefined;
}

export interface WeftaiMcpServer {
  readonly server: McpServer;
  /** Connect over stdio, or over the given transport (used by tests and embedders). */
  connectStdio(transport?: Transport): Promise<void>;
}

/**
 * MCP server exposing `run_plan`, `describe_operations` and `get_result`.
 * Connect with stdio (`connectStdio`) or any MCP transport (`server.connect(transport)`).
 */
export function createMcpServer<Ctx>(
  runtime: Runtime<Ctx>,
  options: McpServerOptions<Ctx>,
): WeftaiMcpServer {
  const sessionId = options.session?.id ?? "default";
  const scoped =
    options.include === undefined ? runtime.registry : runtime.registry.filter(options.include);
  const bound = bindTool(
    runtime,
    {
      name: "run_plan",
      description: scoped.describe(),
      include: options.include,
      allowWrites: options.allowWrites,
      dialect: "union",
      onInvalid: "text",
    },
    { ctx: options.ctx, sessionId },
  );

  const server = new McpServer({
    name: options.name,
    version: options.version ?? VERSION,
  });

  server.registerTool(
    "run_plan",
    {
      description: bound.description,
      inputSchema: PlanSchema,
      annotations: planAnnotations(scoped.operations, options.allowWrites),
    },
    async (input) => {
      const result = await bound.execute(input);
      // a write waiting for the person is not a failure: the text says it waits
      const failed = !result.ok && result.pending.length === 0;
      return { content: [{ type: "text" as const, text: result.text }], isError: failed };
    },
  );

  server.registerTool(
    "describe_operations",
    {
      description: "List operations this server can run, with input shapes and the $ref syntax.",
      inputSchema: z.object({}),
      annotations: LOCAL_READ,
    },
    async () => ({
      content: [{ type: "text" as const, text: scoped.describe() }],
    }),
  );

  server.registerTool(
    "get_result",
    {
      description:
        "Read a stored result by $ref (for example $owned or $owned[2]). Positions index the full set, not a preview.",
      inputSchema: z.object({
        ref: z.string().describe("A $stepId or $stepId[1,3] reference."),
      }),
      annotations: LOCAL_READ,
    },
    async ({ ref }) => {
      const text = formatRefResult(runtime, sessionId, ref);
      const failed = text.startsWith("Could not read");
      return { content: [{ type: "text" as const, text }], isError: failed };
    },
  );

  return {
    server,
    async connectStdio(transport?: Transport) {
      /* istanbul ignore next -- the stdio default needs the real process streams; the CLI's stdio test spawns it */
      await server.connect(transport ?? new StdioServerTransport());
    },
  };
}

/** A tool that reads only what this server already holds. */
const LOCAL_READ = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/**
 * What `run_plan` may do, read off the operations it can run: read-only when none of them writes
 * (or writes are not allowed), destructive when any write it may run is, idempotent only when all
 * of them are, open-world when any reaches outside. Without this a client must assume the worst
 * of every tool, which MCP's defaults do: destructive and open-world.
 */
export function planAnnotations<Ctx>(
  operations: readonly AnyOperation<Ctx>[],
  allowWrites: boolean | undefined,
): {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
} {
  const runnable =
    allowWrites === false
      ? operations.filter((operation) => operation.effects === "read")
      : operations;
  return {
    readOnlyHint: runnable.every((operation) => operation.annotations.readOnly),
    destructiveHint: runnable.some((operation) => operation.annotations.destructive),
    idempotentHint: runnable.every((operation) => operation.annotations.idempotent),
    openWorldHint: runnable.some((operation) => operation.annotations.openWorld),
  };
}

export function formatRefResult<Ctx>(
  runtime: Runtime<Ctx>,
  sessionId: string,
  refText: string,
): string {
  const parsed = parseRef(refText);
  if (!parsed.ok) return `Could not read '${refText}': ${parsed.message}`;
  const stored = runtime.store.get(sessionId, parsed.ref.id);
  if (stored === undefined) {
    const known = runtime.store.list(sessionId).map((item) => item.id);
    const hint =
      known.length === 0
        ? "No results are stored in this session yet. Run a plan first."
        : `Stored results: ${known.join(", ")}.`;
    return `Could not read '${refText}': no result named '${parsed.ref.id}' is stored. ${hint}`;
  }
  try {
    const resolved = resolveRef(stored, parsed.ref);
    const lines = resolved.items.map((item, index) => `  ${index + 1}. ${itemLabel(item)}`);
    return `${resolved.type}: ${resolved.count} matched\n${lines.join("\n")}`;
  } catch (error) {
    // resolveRef only throws RefResolutionError, whose message names the fix.
    return `Could not read '${refText}': ${(error as Error).message}`;
  }
}

function itemLabel(item: unknown): string {
  if (typeof item === "string" || typeof item === "number") return String(item);
  if (typeof item === "object" && item !== null && "label" in item) {
    return String((item as { label: unknown }).label);
  }
  return JSON.stringify(item);
}
