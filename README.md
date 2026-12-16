# @numycode/eve-claude-agent

Run an [eve](https://www.npmjs.com/package/eve) agent on your Claude plan, through the real Claude Code process that the Claude Agent SDK starts. It sits on top of `ai-sdk-provider-claude-code` 4.x (AI SDK v7). It doesn't spoof Claude Code or read its token: Claude Code itself uses the login on your machine.

## Use

1. On the same machine, install Claude Code and run `claude` then `/login` with your Pro account.
2. In the eve app: `npm i @numycode/eve-claude-agent`.
3. `agent/agent.ts`:

```ts
import { defineAgent } from "eve";
import { claudeAgentForEve } from "@numycode/eve-claude-agent";

export default defineAgent({
  model: claudeAgentForEve("sonnet"), // or "opus", "haiku", a full model id
  modelContextWindowTokens: 200_000, // the gateway has no metadata for this model
});
```

## How it works

eve runs the agent loop (approvals, sandbox, durable steps), so eve has to see every tool call.
On each model step:

1. eve's tool declarations become one in-process MCP server (`createAiSdkMcpServer`), so Claude sees them as `mcp__eve__<name>`.
2. Claude Code's own built-in tools are off (`tools: []`). Bash and file work goes through eve's sandbox tools, not your machine.
3. When Claude's message calls eve tools, the step ends at `message_stop`. eve gets ordinary `tool-call`s (prefix removed, parallel calls kept) and `finishReason: tool-calls`. The Claude Code run stays open, waiting in the MCP tool.
4. eve runs the tools and calls the model again with the results. They go back into the same run as real tool results (errors and denials as `isError`), and Claude carries on. A `PreToolUse` hook tells the bridge which call is running; eve tools run one at a time inside Claude Code.
5. `ANTHROPIC_API_KEY` and `CLAUDE_CODE_SIMPLE` are removed from Claude Code's env so it uses your plan login. Pass `env` to override.
6. Claude Code's own settings, CLAUDE.md, hooks, skills, memory, tool search and auto-compaction are off, following [OpenCode's Claude Agent provider](https://github.com/anomalyco/opencode/blob/dev/specs/v2/claude-agent-provider.md). Anything not pre-approved is refused (`permissionMode: "dontAsk"`).

The second argument takes any `ai-sdk-provider-claude-code` setting (`permissionMode`, `systemPrompt`, `onSdkMessage`, ...).

## Limits

- Unofficial: not made, endorsed or supported by Anthropic or Vercel. It runs the Claude Code you installed and signed in to; it never reads or reuses its login.

- Local only (`eve dev` / `eve start` on your machine). A deployment has no Claude login.
- Personal use only. The Agent SDK docs forbid offering claude.ai login or plan limits to other users.
- Fallback: when the held run is gone (eve restarted or replayed a step, a new user message arrived mid-turn, or eve took over 15 minutes to answer), the step starts a new Claude Code run that replays the history as text. Claude then can't tell the old results are real and may repeat a tool call once.
- Held runs live in memory, keyed by tool call id: one process, not shared between eve workers.
- Token usage is unknown on steps that end in a tool call (the run's total comes with its last step), so eve's cost and session limits under-count.
- Ignored by Claude Code: temperature, max output tokens, `toolChoice` other than auto, stop sequences.

`npm test` runs the self-check with a fake Claude Code.

## Releasing

`.github/workflows/publish.yml` stages a release on npm when a `v*` tag is pushed; it goes live only after a maintainer approves it with 2FA.

1. Once, on npmjs.com: package Settings → Trusted publishing → GitHub Actions, with user `numycode`, repository `eve-claude-code`, workflow `publish.yml`, allowed actions: stage only. The first CI publish must happen within 2 days of adding it.
2. Release: `npm version patch && git push --follow-tags`.
3. Approve: `npm stage list @numycode/eve-claude-agent`, then `npm stage approve <stage-id>` (or the Staged Packages tab on npmjs.com).
