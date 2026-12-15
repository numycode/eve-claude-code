import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4FinishReason,
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";
import {
  createAiSdkMcpServer,
  createClaudeCode,
  type ClaudeCodeModelId,
  type ClaudeCodeSettings,
} from "ai-sdk-provider-claude-code";
import { z } from "zod";

const SERVER = "eve";
const PREFIX = `mcp__${SERVER}__`;

type MakeInner = (modelId: ClaudeCodeModelId, settings: ClaudeCodeSettings) => LanguageModelV4;

/**
 * An eve model that runs on the Claude Code login of this machine (your Claude plan),
 * through the Agent SDK's real Claude Code process.
 *
 * eve keeps the agent loop: Claude Code only sees eve's tools as MCP tools. When Claude
 * calls one, the run stops and the call goes back to eve as a normal `tool-call`, so eve's
 * approvals, sandbox, durability and streaming all still apply. The next step replays the
 * history (as text) into a fresh Claude Code run.
 */
export function claudeCodeForEve(
  modelId: ClaudeCodeModelId,
  settings: ClaudeCodeSettings = {},
  makeInner: MakeInner = (id, s) => createClaudeCode()(id, s),
): LanguageModelV4 {
  const doStream = async (options: LanguageModelV4CallOptions) => {
    const fnTools = (options.tools ?? []).filter((t) => t.type === "function");
    const handoff = new AbortController();
    const reason = new Error("eve tool handoff");
    let pending = 0;

    const inner = makeInner(modelId, {
      // Isolation follows OpenCode's Claude Agent provider (specs/v2/claude-agent-provider.md): eve's versions win.
      settingSources: [],
      strictMcpConfig: true,
      skills: [],
      settings: { disableAllHooks: true },
      permissionMode: "dontAsk", // anything not pre-approved is refused, never prompted
      verbatimPrompts: true, // no @path expansion or slash commands in eve's text
      ...settings,
      // No built-in Claude Code tools: eve's own bash/file tools run in eve's sandbox, not on this machine.
      tools: settings.tools ?? [],
      env: {
        ...process.env,
        ANTHROPIC_API_KEY: undefined, // bill the Claude plan login, not an API key eve may have
        CLAUDE_CODE_SIMPLE: undefined, // skips OAuth, so the plan would not be used
        CLAUDE_CODE_EFFORT_LEVEL: undefined,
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
                  // Never runs the tool (eve does). Backstop in case message_stop was missed.
                  execute: () => {
                    setTimeout(() => handoff.abort(reason), 1000);
                    return new Promise((_, reject) => handoff.signal.addEventListener("abort", () => reject(reason)));
                  },
                },
              ]),
            ),
          ),
        },
        allowedTools: [...(settings.allowedTools ?? []), ...fnTools.map((t) => PREFIX + t.name)],
      }),
      onSdkMessage: (m) => {
        // Count top-level calls to eve tools; stop once Claude's whole message (all parallel calls) is in.
        if (m.type === "stream_event" && m.parent_tool_use_id == null) {
          const e = m.event;
          if (e.type === "content_block_start" && e.content_block.type === "tool_use" && e.content_block.name.startsWith(PREFIX)) pending++;
          if (e.type === "message_stop" && pending > 0) handoff.abort(reason);
        }
        return settings.onSdkMessage?.(m);
      },
    });

    const { stream, ...rest } = await inner.doStream({
      ...options,
      tools: undefined,
      toolChoice: undefined,
      abortSignal: options.abortSignal ? AbortSignal.any([options.abortSignal, handoff.signal]) : handoff.signal,
    });
    return { ...rest, stream: stream.pipeThrough(bridge(reason)) };
  };

  return {
    specificationVersion: "v4",
    provider: "claude-code-eve",
    modelId,
    supportedUrls: {},
    doStream,
    async doGenerate(options) {
      const { stream, request, response } = await doStream(options);
      return { ...(await collect(stream)), request, response };
    },
  };
}

/** Turns Claude Code's provider-executed `mcp__eve__*` calls into plain tool calls for eve. */
export function bridge(reason: unknown): TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart> {
  const ids = new Set<string>();
  let calls = 0;
  let done = false;
  const finishReason = (): LanguageModelV4FinishReason => ({ unified: "tool-calls", raw: "tool_use" });
  return new TransformStream({
    transform(part, out) {
      if (done) return;
      switch (part.type) {
        case "tool-input-start":
          if (!part.toolName.startsWith(PREFIX)) break;
          ids.add(part.id);
          return out.enqueue({ type: "tool-input-start", id: part.id, toolName: part.toolName.slice(PREFIX.length) });
        case "tool-call":
          if (!part.toolName.startsWith(PREFIX)) break;
          ids.add(part.toolCallId);
          calls++;
          return out.enqueue({ type: "tool-call", toolCallId: part.toolCallId, toolName: part.toolName.slice(PREFIX.length), input: part.input });
        case "tool-result":
          if (ids.has(part.toolCallId)) return; // the never-run MCP stub's result
          break;
        case "error":
          if (part.error !== reason) break;
          done = true;
          return out.enqueue({ type: "finish", usage: emptyUsage(), finishReason: finishReason() });
        case "finish":
          done = true;
          if (calls > 0) return out.enqueue({ ...part, finishReason: finishReason() });
          break;
      }
      out.enqueue(part);
    },
  });
}

function toZodObject(schema: unknown) {
  try {
    const s = z.fromJSONSchema(schema as never);
    if (s instanceof z.ZodObject) return s;
  } catch {}
  // shortcut: schemas zod can't convert reach Claude as an open object; eve still validates the input. Upgrade if a tool needs its schema shown.
  return z.looseObject({});
}

async function collect(stream: ReadableStream<LanguageModelV4StreamPart>) {
  const content: LanguageModelV4Content[] = [];
  const text = new Map<string, { type: "text" | "reasoning"; text: string }>();
  let finish: Extract<LanguageModelV4StreamPart, { type: "finish" }> | undefined;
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
