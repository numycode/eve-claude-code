import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import type { LanguageModelV4, LanguageModelV4Prompt, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { ClaudeCodeSettings } from "ai-sdk-provider-claude-code";
import { claudeAgentForEve } from "./index.ts";

type Part = LanguageModelV4StreamPart;
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const weather = {
  type: "function" as const,
  name: "get_weather",
  description: "Get the weather.",
  inputSchema: { type: "object" as const, properties: { city: { type: "string" as const } }, required: ["city"] },
};
const user: LanguageModelV4Prompt = [{ role: "user", content: [{ type: "text", text: "weather in Oslo and Rome?" }] }];
const calls = [{ id: "toolu_1", city: "Oslo" }, { id: "toolu_2", city: "Rome" }];

/**
 * Fake Claude Code run: one message with two parallel eve tool calls, then it runs them one at a
 * time the way the CLI does (PreToolUse hook, then the MCP tool), then answers with what it got.
 */
function fakeClaude() {
  const seen = { runs: 0, settings: [] as ClaudeCodeSettings[], signals: [] as AbortSignal[], gotBack: [] as unknown[] };
  const make = (_id: string, settings: ClaudeCodeSettings): LanguageModelV4 => ({
    specificationVersion: "v4", provider: "fake", modelId: "fake", supportedUrls: {},
    doGenerate: () => { throw new Error("unused"); },
    async doStream(options) {
      seen.runs++;
      seen.settings.push(settings);
      seen.signals.push(options.abortSignal!);
      const raw = (event: unknown): Part => ({ type: "raw", rawValue: { type: "stream_event", parent_tool_use_id: null, event } });
      const stream = new ReadableStream<Part>({
        async start(c) {
          c.enqueue({ type: "stream-start", warnings: [] });
          c.enqueue({ type: "text-start", id: "t1" });
          c.enqueue({ type: "text-delta", id: "t1", delta: "checking" });
          c.enqueue({ type: "text-end", id: "t1" });
          for (const { id, city } of calls) {
            c.enqueue({ type: "tool-input-start", id, toolName: "mcp__eve__get_weather", providerExecuted: true, dynamic: true });
            c.enqueue({ type: "tool-input-end", id });
            c.enqueue({ type: "tool-call", toolCallId: id, toolName: "mcp__eve__get_weather", input: JSON.stringify({ city }), providerExecuted: true, dynamic: true });
          }
          c.enqueue(raw({ type: "message_stop" }));
          const handler = (settings.mcpServers!.eve as any).instance._registeredTools.get_weather.handler;
          const preToolUse = settings.hooks!.PreToolUse!.at(-1)!.hooks[0];
          for (const { id, city } of calls) {
            await preToolUse({}, id, { signal: options.abortSignal });
            const result = await handler({ city }, {});
            seen.gotBack.push(result);
            c.enqueue({ type: "tool-result", toolCallId: id, toolName: "mcp__eve__get_weather", result, providerExecuted: true } as Part);
          }
          c.enqueue({ type: "text-start", id: "t2" });
          c.enqueue({ type: "text-delta", id: "t2", delta: "done" });
          c.enqueue({ type: "text-end", id: "t2" });
          c.enqueue({ type: "finish", usage, finishReason: { unified: "stop", raw: "end_turn" } });
          c.close();
        },
      });
      return { stream };
    },
  });
  return { seen, make };
}

async function read(stream: ReadableStream<Part>) {
  const parts: Part[] = [];
  for await (const p of stream) parts.push(p);
  return parts;
}

const afterCalls: LanguageModelV4Prompt = [
  ...user,
  { role: "assistant", content: calls.map(({ id, city }) => ({ type: "tool-call" as const, toolCallId: id, toolName: "get_weather", input: { city } })) },
];
const results: LanguageModelV4Prompt[number] = {
  role: "tool",
  content: [
    { type: "tool-result", toolCallId: "toolu_1", toolName: "get_weather", output: { type: "json", value: { sky: "snow" } } },
    { type: "tool-result", toolCallId: "toolu_2", toolName: "get_weather", output: { type: "execution-denied", reason: "not approved" } },
  ],
};

test("eve's tool results go back into the same Claude Code run", async () => {
  const { seen, make } = fakeClaude();
  const model = claudeAgentForEve("sonnet", {}, make);

  const step1 = await read((await model.doStream({ prompt: user, tools: [weather] })).stream);
  assert.deepEqual(step1.filter((p) => p.type === "tool-call"), [
    { type: "tool-call", toolCallId: "toolu_1", toolName: "get_weather", input: '{"city":"Oslo"}' },
    { type: "tool-call", toolCallId: "toolu_2", toolName: "get_weather", input: '{"city":"Rome"}' },
  ]);
  assert.equal((step1.at(-1) as Extract<Part, { type: "finish" }>).finishReason.unified, "tool-calls");
  assert.ok(!step1.some((p) => p.type === "raw"), "raw parts stay hidden unless eve asks");

  const step2 = await read((await model.doStream({ prompt: [...afterCalls, results], tools: [weather] })).stream);
  assert.equal(seen.runs, 1, "no second Claude Code run");
  assert.deepEqual(seen.gotBack, [
    { content: [{ type: "text", text: '{"sky":"snow"}' }] },
    { isError: true, content: [{ type: "text", text: "Execution denied: not approved" }] },
  ]);
  assert.equal(step2[0].type, "stream-start");
  assert.ok(!step2.some((p) => p.type === "tool-result"), "the stub's copies of eve's results are dropped");
  assert.deepEqual(step2.filter((p) => p.type === "text-delta").map((p) => p.delta), ["done"]);
  assert.equal((step2.at(-1) as Extract<Part, { type: "finish" }>).finishReason.unified, "stop");

  const s = seen.settings[0];
  assert.deepEqual(s.tools, []);
  assert.deepEqual(s.allowedTools, ["mcp__eve__get_weather"]);
  assert.equal(s.permissionMode, "dontAsk");
  assert.equal(s.env?.ANTHROPIC_API_KEY, undefined);
  assert.equal(s.env?.ENABLE_TOOL_SEARCH, "false");
  if (process.platform === "linux" && process.arch === "x64") {
    assert.match(s.pathToClaudeCodeExecutable!, /claude-agent-sdk-linux-x64[\\/]claude$/);
    assert.ok(existsSync(s.pathToClaudeCodeExecutable!), "the native binary is where the path says");
    const version = (p: string) => JSON.parse(readFileSync(new URL(`../node_modules/${p}/package.json`, import.meta.url), "utf8")).version;
    assert.equal(version("@anthropic-ai/claude-agent-sdk-linux-x64"), version("@anthropic-ai/claude-agent-sdk"), "binary and SDK versions match");
  }
});

test("a new user message mid-turn stops the held run and replays", async () => {
  const { seen, make } = fakeClaude();
  const model = claudeAgentForEve("sonnet", {}, make);
  await read((await model.doStream({ prompt: user, tools: [weather] })).stream);

  const steered = [...afterCalls, results, { role: "user" as const, content: [{ type: "text" as const, text: "also Paris" }] }];
  await model.doStream({ prompt: steered, tools: [weather] });
  assert.equal(seen.runs, 2);
  assert.ok(seen.signals[0].aborted, "the old run was stopped");
  assert.ok(!seen.signals[1].aborted);
});

test("cancelling the turn stops the held run", async () => {
  const { seen, make } = fakeClaude();
  const model = claudeAgentForEve("sonnet", {}, make);
  const turn = new AbortController();
  await read((await model.doStream({ prompt: user, tools: [weather], abortSignal: turn.signal })).stream);
  assert.ok(!seen.signals[0].aborted, "held while eve runs the tools");

  turn.abort();
  assert.ok(seen.signals[0].aborted, "the held run was stopped");
  await model.doStream({ prompt: [...afterCalls, results], tools: [weather] });
  assert.equal(seen.runs, 2, "the next step can't resume a stopped run");
});

test("Claude Code accepts what eve accepts: `format` is not enforced", async () => {
  const { seen, make } = fakeClaude();
  const email = {
    type: "function" as const,
    name: "send_email",
    inputSchema: { type: "object" as const, properties: { to: { type: "string" as const, format: "email" }, format: { type: "string" as const } }, required: ["to"] },
  };
  await claudeAgentForEve("sonnet", {}, make).doStream({ prompt: user, tools: [weather, email] });
  const schema = (seen.settings[0].mcpServers!.eve as any).instance._registeredTools.send_email.inputSchema;
  assert.ok(schema.safeParse({ to: "Bob <bob@x.com>" }).success);
  assert.ok(!schema.safeParse({ to: 1 }).success, "types are still checked");
  assert.ok("format" in schema.shape, "a property named format is kept");
});

test("a turn without tools passes through", async () => {
  const make = (): LanguageModelV4 => ({
    specificationVersion: "v4", provider: "fake", modelId: "fake", supportedUrls: {},
    doGenerate: () => { throw new Error("unused"); },
    async doStream() {
      const items: Part[] = [
        { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "hi" }, { type: "text-end", id: "t" },
        { type: "finish", usage, finishReason: { unified: "stop", raw: "end_turn" } },
      ];
      return { stream: new ReadableStream({ start(c) { items.forEach((i) => c.enqueue(i)); c.close(); } }) };
    },
  });
  const res = await claudeAgentForEve("sonnet", {}, make).doGenerate({ prompt: user });
  assert.deepEqual(res.content, [{ type: "text", text: "hi" }]);
  assert.equal(res.finishReason.unified, "stop");
});
