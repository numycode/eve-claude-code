import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4FinishReason,
  LanguageModelV4StreamPart,
  LanguageModelV4ToolResultOutput,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";
import {
  createAiSdkMcpServer,
  createClaudeCode,
  type ClaudeCodeModelId,
  type ClaudeCodeSettings,
} from "ai-sdk-provider-claude-code";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { z } from "zod";

const SERVER = "eve";
const PREFIX = `mcp__${SERVER}__`;
// shortcut: a run waiting this long for eve's results is stopped and the next step replays as text; raise it if approvals take longer.
const IDLE_MS = 15 * 60_000;
const TOOL_CALLS: LanguageModelV4FinishReason = { unified: "tool-calls", raw: "tool_use" };

// The SDK finds its native binary next to its own files, which a bundled deployment (Vercel) moves away.
// Resolving the platform package from here lets eve's build trace it and gives the SDK a real path.
const CLAUDE_BIN = (() => {
  try {
    const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`;
    return join(dirname(createRequire(import.meta.url).resolve(pkg)), process.platform === "win32" ? "claude.exe" : "claude");
  } catch {
    return undefined; // not installed for this platform: the SDK's own lookup applies
  }
})();

type Part = LanguageModelV4StreamPart;
type MakeInner = (modelId: ClaudeCodeModelId, settings: ClaudeCodeSettings) => LanguageModelV4;

/** One live Claude Code run, held open while eve runs the tools Claude called. */
type Run = {
  reader?: ReadableStreamDefaultReader<Part>;
  abort: AbortController;
  ids: Set<string>; // every eve tool call of this run, to drop the stub's own results
  waiting: string[]; // the cut step's calls, which eve must answer
  answers: Map<string, { promise: Promise<LanguageModelV4ToolResultOutput>; resolve: (o: LanguageModelV4ToolResultOutput) => void }>;
  current?: string; // tool_use id from PreToolUse; eve tools run one at a time, so it names the executing call
  idle?: ReturnType<typeof setTimeout>;
};
const held = new Map<string, Run>(); // waiting tool call id -> run

/**
 * An eve model that runs on the Claude Code login of this machine (your Claude plan),
 * through the Agent SDK's real Claude Code process.
 *
 * eve keeps the agent loop: Claude Code sees eve's tools as MCP tools. When Claude calls them,
 * the step ends with plain `tool-call`s for eve, while the Claude Code run waits. eve's results
 * go back into that same run, so Claude sees real tool results. If the run is gone (restart,
 * timeout, a new user message mid-turn), the step starts a new run that replays the history as text.
 */
export function claudeAgentForEve(
  modelId: ClaudeCodeModelId,
  settings: ClaudeCodeSettings = {},
  makeInner: MakeInner = (id, s) => createClaudeCode()(id, s),
): LanguageModelV4 {
  const doStream = async (options: LanguageModelV4CallOptions) => {
    const last = options.prompt.at(-1);
    if (last?.role === "tool") {
      const results = last.content.flatMap((p) => (p.type === "tool-result" ? [p] : []));
      const run = held.get(results[0]?.toolCallId);
      if (run && run.waiting.length === results.length && results.every((r) => run.waiting.includes(r.toolCallId))) {
        release(run);
        for (const r of results) slot(run, r.toolCallId).resolve(r.output);
        return { stream: step(run, options, true) };
      }
    }
    // New run. Stop held runs this history has moved past (steering message, crash replay).
    for (const m of options.prompt) {
      if (m.role === "tool") for (const p of m.content) if (p.type === "tool-result") kill(held.get(p.toolCallId));
    }

    const fnTools = (options.tools ?? []).filter((t) => t.type === "function");
    const run: Run = { abort: new AbortController(), ids: new Set(), waiting: [], answers: new Map() };
    const inner = makeInner(modelId, {
      // Isolation follows OpenCode's Claude Agent provider (specs/v2/claude-agent-provider.md): eve's versions win.
      settingSources: [],
      strictMcpConfig: true,
      skills: [],
      settings: { disableAllHooks: true },
      permissionMode: "dontAsk", // anything not pre-approved is refused, never prompted
      verbatimPrompts: true, // no @path expansion or slash commands in eve's text
      ...(CLAUDE_BIN && { pathToClaudeCodeExecutable: CLAUDE_BIN }),
      ...settings,
      // No built-in Claude Code tools: eve's own bash/file tools run in eve's sandbox, not on this machine.
      tools: settings.tools ?? [],
      env: {
        ...process.env,
        ANTHROPIC_API_KEY: undefined, // bill the Claude plan login, not an API key eve may have
        CLAUDE_CODE_SIMPLE: undefined, // skips OAuth, so the plan would not be used
        CLAUDE_CODE_EFFORT_LEVEL: undefined,
        MCP_TOOL_TIMEOUT: undefined, // would fail eve tools that wait on approvals
        ENABLE_TOOL_SEARCH: "false", // would hide every eve tool behind a search
        DISABLE_AUTO_COMPACT: "1", // eve compacts
        CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1",
        ...settings.env,
      },
      ...(fnTools.length > 0 && {
        mcpServers: {
          ...settings.mcpServers,
          [SERVER]: createAiSdkMcpServer(
            SERVER,
            Object.fromEntries(
              fnTools.map((t) => [
                t.name,
                {
                  description: t.description ?? "",
                  inputSchema: toZodObject(t.inputSchema),
                  // eve runs the tool; this waits for its result. Thrown errors reach Claude as isError.
                  execute: async () => {
                    if (!run.current) throw new Error("eve bridge: no tool_use id for this call");
                    return toText(await slot(run, run.current).promise);
                  },
                },
              ]),
            ),
          ),
        },
        allowedTools: [...(settings.allowedTools ?? []), ...fnTools.map((t) => PREFIX + t.name)],
        hooks: {
          ...settings.hooks,
          PreToolUse: [
            ...(settings.hooks?.PreToolUse ?? []),
            { hooks: [async (_input: unknown, toolUseId: unknown) => ((run.current = toolUseId as string), {})] },
          ],
        },
      }),
    });

    const { stream, ...rest } = await inner.doStream({
      ...options,
      tools: undefined,
      toolChoice: undefined,
      includeRawChunks: true, // message_stop arrives in stream order, so the step is cut at the right place
      abortSignal: run.abort.signal,
    });
    run.reader = stream.getReader();
    return { ...rest, stream: step(run, options, false) };
  };

  return {
    specificationVersion: "v4",
    provider: "claude-agent",
    modelId,
    supportedUrls: {},
    doStream,
    async doGenerate(options) {
      const { stream, request, response } = await doStream(options);
      return { ...(await collect(stream)), request, response };
    },
  };
}

/** One eve step read from a run: Claude's `mcp__eve__*` calls become plain tool calls, cut at message_stop. */
function step(run: Run, options: LanguageModelV4CallOptions, resumed: boolean): ReadableStream<Part> {
  const calls: string[] = [];
  let start = resumed;
  options.abortSignal?.addEventListener("abort", () => kill(run, options.abortSignal?.reason), { once: true });
  return new ReadableStream<Part>({
    async pull(out) {
      if (start) {
        start = false;
        return out.enqueue({ type: "stream-start", warnings: [] });
      }
      for (;;) {
        const { done, value: part } = await run.reader!.read();
        if (done) return out.close();
        switch (part.type) {
          case "raw": {
            const m = part.rawValue as { type?: string; parent_tool_use_id?: string | null; event?: { type?: string } };
            if (calls.length > 0 && m.type === "stream_event" && m.parent_tool_use_id == null && m.event?.type === "message_stop") {
              hold(run, calls);
              out.enqueue({ type: "finish", usage: emptyUsage(), finishReason: TOOL_CALLS });
              return out.close();
            }
            if (options.includeRawChunks) return out.enqueue(part);
            continue;
          }
          case "tool-input-start":
            if (!part.toolName.startsWith(PREFIX)) break;
            run.ids.add(part.id);
            return out.enqueue({ type: "tool-input-start", id: part.id, toolName: part.toolName.slice(PREFIX.length) });
          case "tool-call":
            if (!part.toolName.startsWith(PREFIX)) break;
            run.ids.add(part.toolCallId);
            calls.push(part.toolCallId);
            return out.enqueue({ type: "tool-call", toolCallId: part.toolCallId, toolName: part.toolName.slice(PREFIX.length), input: part.input });
          case "tool-result":
            if (run.ids.has(part.toolCallId)) continue; // the stub's copy of eve's result
            break;
          case "finish":
            if (calls.length > 0) return out.enqueue({ ...part, finishReason: TOOL_CALLS });
            break;
        }
        return out.enqueue(part);
      }
    },
    cancel: (reason) => kill(run, reason),
  });
}

function slot(run: Run, id: string) {
  let s = run.answers.get(id);
  if (!s) {
    let resolve!: (o: LanguageModelV4ToolResultOutput) => void;
    s = { promise: new Promise((r) => (resolve = r)), resolve };
    run.answers.set(id, s);
  }
  return s;
}

function hold(run: Run, calls: string[]) {
  run.waiting = calls;
  for (const id of calls) held.set(id, run);
  run.idle = setTimeout(() => kill(run), IDLE_MS);
  run.idle.unref?.();
}

function release(run: Run) {
  clearTimeout(run.idle);
  for (const id of run.waiting) held.delete(id);
  run.waiting = [];
}

function kill(run: Run | undefined, reason?: unknown) {
  if (!run) return;
  release(run);
  run.abort.abort(reason);
  run.reader?.cancel(reason).catch(() => {});
}

function toText(o: LanguageModelV4ToolResultOutput): string {
  switch (o.type) {
    case "text": return o.value;
    case "json": return JSON.stringify(o.value);
    case "error-text": throw new Error(o.value);
    case "error-json": throw new Error(JSON.stringify(o.value));
    case "execution-denied": throw new Error(`Execution denied${o.reason ? `: ${o.reason}` : ""}`);
    // shortcut: files and images in a result reach Claude as a [file] marker; forward them if a tool returns any.
    case "content": return o.value.map((p) => (p.type === "text" ? p.text : `[${p.type}]`)).join("\n");
  }
}

function toZodObject(schema: unknown) {
  try {
    // eve treats `format` as a note only; if zod enforced it, Claude Code would reject a call eve already ran.
    const noFormat = JSON.parse(JSON.stringify(schema), (k, v) => (k === "format" && typeof v === "string" ? undefined : v));
    const s = z.fromJSONSchema(noFormat);
    if (s instanceof z.ZodObject) return s;
  } catch {}
  // shortcut: schemas zod can't convert reach Claude as an open object; eve still validates the input. Upgrade if a tool needs its schema shown.
  return z.looseObject({});
}

async function collect(stream: ReadableStream<Part>) {
  const content: LanguageModelV4Content[] = [];
  const text = new Map<string, { type: "text" | "reasoning"; text: string }>();
  let finish: Extract<Part, { type: "finish" }> | undefined;
  const warnings = [];
  for await (const part of stream) {
    switch (part.type) {
      case "stream-start": warnings.push(...part.warnings); break;
      case "text-start": case "reasoning-start": {
        const c = { type: part.type === "text-start" ? "text" as const : "reasoning" as const, text: "" };
        text.set(part.id, c);
        content.push(c);
        break;
      }
      case "text-delta": case "reasoning-delta": text.get(part.id)!.text += part.delta; break;
      case "tool-call": case "tool-result": case "file": case "source": content.push(part); break;
      case "finish": finish = part; break;
      case "error": throw part.error;
    }
  }
  return { content, warnings, usage: finish?.usage ?? emptyUsage(), finishReason: finish?.finishReason ?? { unified: "other" as const, raw: undefined }, providerMetadata: finish?.providerMetadata };
}

const emptyUsage = (): LanguageModelV4Usage => ({
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
});
