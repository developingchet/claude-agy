# MCP tool results in ACP tool updates

`agy acp` reports tool calls, including calls to MCP server tools, with ACP `session/update` notifications.
`scripts/lib/acp.mjs` is the client side of that session; this page describes how an MCP tool result maps into an
ACP `tool_call_update` and how the wrapper reads the update.

## The `tool_call_update` shape

A tool call update is a `session/update` notification whose `params.update` has `sessionUpdate:
"tool_call_update"`. The fields used here are those defined by the
[ACP tool calls reference](https://agentclientprotocol.com/protocol/v2/tool-calls):

| Field | Meaning |
| --- | --- |
| `toolCallId` | Required. The call this update belongs to; updates are upserts keyed by this value. |
| `name`, `title`, `kind` | Optional tool identity and display metadata. MCP calls reported by AGY use names of the form `mcp_<server>_<tool>`. |
| `status` | Optional tool status, such as `pending`, `in_progress`, `completed` or `failed`. |
| `content` | Optional display content, as `ToolCallContent[]` items such as `{ "type": "content", "content": { "type": "text", "text": "..." } }`. |
| `rawInput` | Optional raw input sent to the tool; any JSON value. |
| `rawOutput` | Optional raw output returned by the tool; any JSON value, including an object, array, scalar or `null`. See the [ACP schema](https://agentclientprotocol.com/protocol/v2/schema). |

`rawOutput` is not typed as a string. For an MCP tool, pass the **complete MCP `CallToolResult` object** as
`rawOutput`, unchanged. Its shape is the one defined by the
[MCP tools specification](https://modelcontextprotocol.io/specification/2025-06-18/server/tools#calling-tools):

```json
{
  "content": [
    { "type": "text", "text": "3 matches in 2 files" }
  ],
  "isError": false,
  "structuredContent": {
    "matches": 3,
    "files": 2
  }
}
```

`content` and `isError` are the core MCP result fields; `structuredContent` and `_meta` stay inside the same
object when the server returned them. Keep `rawOutput` as a JSON object rather than a stringified result, and keep
the full object even when you also derive ACP `content` for display. An MCP tool-execution error is still a
`CallToolResult` with `"isError": true`: preserve it in `rawOutput` and report `status: "failed"`.

ACP v2 treats `tool_call_update` as a patch: an omitted field leaves the stored value unchanged, `null` clears it,
and a concrete value replaces it. `content` and `locations` are replaced as whole arrays. ACP v1 treats `null` like
omission for `rawInput` and `rawOutput`, leaving the previous value unchanged. Send `rawOutput` on the update that
completes the call, and include the fields needed by the client on the first update for a new `toolCallId`.

## Wire example

```json
{
  "jsonrpc": "2.0",
  "method": "session/update",
  "params": {
    "sessionId": "sess_001",
    "update": {
      "sessionUpdate": "tool_call_update",
      "toolCallId": "call_001",
      "name": "mcp_workspace_search_files",
      "title": "Searching the workspace",
      "kind": "search",
      "status": "completed",
      "rawInput": { "query": "TODO" },
      "content": [
        {
          "type": "content",
          "content": { "type": "text", "text": "3 matches in 2 files" }
        }
      ],
      "rawOutput": {
        "content": [
          { "type": "text", "text": "3 matches in 2 files" }
        ],
        "isError": false,
        "structuredContent": { "matches": 3, "files": 2 }
      }
    }
  }
}
```

## Building the update

This example maps an MCP `tools/call` result to an ACP update. Text blocks are copied into ACP display `content`
for convenience; the complete result is carried in `rawOutput`.

```js
function mcpResultUpdate({ sessionId, toolCallId, toolName, input, mcpResult }) {
  const content = Array.isArray(mcpResult.content)
    ? mcpResult.content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => ({
        type: 'content',
        content: { type: 'text', text: block.text },
      }))
    : [];
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        name: toolName, // e.g. mcp_workspace_search_files
        status: mcpResult.isError ? 'failed' : 'completed',
        content,
        rawInput: input,
        rawOutput: mcpResult,
      },
    },
  };
}
```

Other MCP content types (images, audio, embedded resources) stay in `rawOutput`; map them to ACP display content
only when the client supports the matching ACP content block.

## How the wrapper consumes the update

- `scripts/lib/acp.mjs` handles both `tool_call` and `tool_call_update` in `handleSessionUpdate`. The first update
  for a `toolCallId` increments the step and tool-action counters; later updates for the same id do not.
- Under `--enforce client`, `scripts/lib/acp-policy.mjs` audits the update's tool name, input, paths and status.
  It does not decide policy from `rawOutput`.
- The full `update` object, including `rawOutput`, is passed to the ACP `onProgress` callback unchanged.
  `scripts/lib/progress.mjs` keeps only compact progress fields (`id`, `name`, `status`) in the progress snapshot;
  it does not copy `rawOutput` there.
- In Auto mode, an MCP tool call that raises a client permission request follows the same permission handling as
  any other tool call: the run answers `allow_once` only for the read-only tools of the task context server AGY
  attached, and rejects other prompts.
