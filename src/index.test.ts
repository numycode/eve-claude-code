import assert from "node:assert/strict";
import { test } from "node:test";
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { ClaudeCodeSettings } from "ai-sdk-provider-claude-code";
import { claudeCodeForEve } from "./index.ts";

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const weather = {
  type: "function" as const,
  name: "get_weather",
  description: "Get the weather.",
  inputSchema: { type: "object" as const, properties: { city: { type: "string" as const } }, required: ["city"] },
};

/** Fake Claude Code: one assistant message with two parallel eve tool calls, then waits to be stopped. */
function fakeClaude(seen: { settings?: ClaudeCodeSettings; options?: LanguageModelV4CallOptions }) {
  return (_id: string, settings: ClaudeCodeSettings): LanguageModelV4 => ({
    specificationVersion: "v4", provider: "fake", modelId: "fake", supportedUrls: {},
    doGenerate: () => { throw new Error("unused"); },
    async doStream(options) {
      seen.settings = settings;
      seen.options = options;
      const sdk = (event: unknown) => settings.onSdkMessage?.({ type: "stream_event", parent_tool_use_id: null, event } as never);
      const stream = new ReadableStream<LanguageModelV4StreamPart>({
        async start(c) {
          c.enqueue({ type: "stream-start", warnings: [] });
          c.enqueue({ type: "text-start", id: "t" });
          c.enqueue({ type: "text-delta", id: "t", delta: "checking" });
          c.enqueue({ type: "text-end", id: "t" });
          for (const [id, city] of [["toolu_1", "Oslo"], ["toolu_2", "Rome"]]) {
            sdk({ type: "content_block_start", content_block: { type: "tool_use", name: "mcp__eve__get_weather" } });
            c.enqueue({ type: "tool-input-start", id, toolName: "mcp__eve__get_weather", providerExecuted: true, dynamic: true });
            c.enqueue({ type: "tool-input-end", id });
            c.enqueue({ type: "tool-call", toolCallId: id, toolName: "mcp__eve__get_weather", input: JSON.stringify({ city }), providerExecuted: true, dynamic: true });
          }
          sdk({ type: "message_stop" });
          const signal = options.abortSignal!;
          await new Promise((r) => (signal.aborted ? r(0) : signal.addEventListener("abort", r)));
          c.enqueue({ type: "error", error: signal.reason }); // what the real provider emits on abort
          c.close();
        },
      });
      return { stream };
    },
  });
}

test("eve tool calls go back to eve and the run stops", async () => {
  const seen: Parameters<typeof fakeClaude>[0] = {};
  const model = claudeCodeForEve("sonnet", {}, fakeClaude(seen));
  const { stream } = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [weather] });
  const parts: LanguageModelV4StreamPart[] = [];
  for await (const p of stream) parts.push(p);

  const calls = parts.filter((p) => p.type === "tool-call");
  assert.deepEqual(calls, [
    { type: "tool-call", toolCallId: "toolu_1", toolName: "get_weather", input: '{"city":"Oslo"}' },
    { type: "tool-call", toolCallId: "toolu_2", toolName: "get_weather", input: '{"city":"Rome"}' },
  ]);
  assert.equal(parts.at(-1)?.type, "finish");
  assert.equal((parts.at(-1) as { finishReason: { unified: string } }).finishReason.unified, "tool-calls");
  assert.ok(!parts.some((p) => p.type === "error"));

  assert.equal(seen.options?.tools, undefined);
  assert.deepEqual(seen.settings?.tools, []);
  assert.deepEqual(seen.settings?.allowedTools, ["mcp__eve__get_weather"]);
  assert.equal(seen.settings?.env?.ANTHROPIC_API_KEY, undefined);
  assert.equal(seen.settings?.env?.ENABLE_TOOL_SEARCH, "false");
  assert.equal(seen.settings?.permissionMode, "dontAsk");
  assert.ok(seen.settings?.mcpServers?.eve, "eve MCP server is registered");
});

test("a turn without tool calls passes through", async () => {
  const inner = (_: string, __: ClaudeCodeSettings): LanguageModelV4 => ({
    specificationVersion: "v4", provider: "fake", modelId: "fake", supportedUrls: {},
    doGenerate: () => { throw new Error("unused"); },
    async doStream() {
      const items: LanguageModelV4StreamPart[] = [
        { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "done" }, { type: "text-end", id: "t" },
        { type: "finish", usage, finishReason: { unified: "stop", raw: "end_turn" } },
      ];
      return { stream: new ReadableStream({ start(c) { items.forEach((i) => c.enqueue(i)); c.close(); } }) };
    },
  });
  const res = await claudeCodeForEve("sonnet", {}, inner).doGenerate({ prompt: [], tools: [weather] });
  assert.deepEqual(res.content, [{ type: "text", text: "done" }]);
  assert.equal(res.finishReason.unified, "stop");
});
