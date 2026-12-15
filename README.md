# eve-claude-code

Run an [eve](https://www.npmjs.com/package/eve) agent on your Claude plan, through the real Claude Code process that the Claude Agent SDK starts. It sits on top of `ai-sdk-provider-claude-code` 4.x (AI SDK v7). It doesn't spoof Claude Code or read its token: Claude Code itself uses the login on your machine.

## Use

1. On the same machine, install Claude Code and run `claude` then `/login` with your Pro account.
2. Add this package to the eve app (`npm i ../eve-claude-code` or copy `src/index.ts`).
3. `agent/agent.ts`:

```ts
import { defineAgent } from "eve";
import { claudeCodeForEve } from "eve-claude-code";

export default defineAgent({
  model: claudeCodeForEve("sonnet"), // or "opus", "haiku", a full model id
  modelContextWindowTokens: 200_000, // the gateway has no metadata for this model
});
```

## How it works

eve runs the agent loop (approvals, sandbox, durable steps), so eve has to see every tool call.
On each model step:

1. eve's tool declarations become one in-process MCP server (`createAiSdkMcpServer`), so Claude sees them as `mcp__eve__<name>`.
2. Claude Code's own built-in tools are off (`tools: []`). Bash and file work goes through eve's sandbox tools, not your machine.
3. When Claude's message calls eve tools, the run is stopped at `message_stop`. eve gets ordinary `tool-call`s (prefix removed, parallel calls kept) and `finishReason: tool-calls`. The MCP stub never runs anything.
4. eve runs the tools and calls the model again. The provider replays the history to a fresh Claude Code run.
5. `ANTHROPIC_API_KEY` and `CLAUDE_CODE_SIMPLE` are removed from Claude Code's env so it uses your plan login. Pass `env` to override.
6. Claude Code's own settings, CLAUDE.md, hooks, skills, memory, tool search and auto-compaction are off, following [OpenCode's Claude Agent provider](https://github.com/anomalyco/opencode/blob/dev/specs/v2/claude-agent-provider.md). Anything not pre-approved is refused (`permissionMode: "dontAsk"`).

The second argument takes any `ai-sdk-provider-claude-code` setting (`permissionMode`, `systemPrompt`, `onSdkMessage`, ...).

## Limits

- Local only (`eve dev` / `eve start` on your machine). A deployment has no Claude login.
- Personal use only. The Agent SDK docs forbid offering claude.ai login or plan limits to other users.
- Each step starts a new Claude Code process and replays the history as text (`[Tool call: x(...)]`, `Tool Result (x): ...`). Expect slower steps than a direct API model, and weaker prompt caching.
- Token usage is unknown on steps that end in a tool call, so eve's cost and session limits under-count.
- Ignored by Claude Code: temperature, max output tokens, `toolChoice` other than auto, stop sequences.

`npm test` runs the self-check with a fake Claude Code.
