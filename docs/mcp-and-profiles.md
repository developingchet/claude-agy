# MCP servers and profiles

## Where servers are configured

| Scope | File |
| --- | --- |
| All projects | `~/.gemini/config/mcp_config.json` |
| One workspace | `<workspace>/.agents/mcp_config.json` |
| A plugin | `~/.gemini/config/plugins/<plugin>/mcp_config.json` |

`~` is `%USERPROFILE%` on Windows. Google's [MCP page](https://antigravity.google/docs/mcp) describes the format.
`agy mcp list` shows each configured server and whether it is enabled; `add`, `remove`, `enable` and `disable` edit
the entries. For how an MCP tool result is carried in an ACP `tool_call_update`, see
[acp-tool-updates.md](acp-tool-updates.md).

## Disabled servers

Google documents `"disabled": true` (`agy mcp disable <name>`) as suspending a server. AGY 1.6.4 on Windows still
starts the process of a disabled stdio server, from the user file or a plugin, even for `agy -p /config` and
`agy models`. The upstream report is
[antigravity-cli#1088](https://github.com/google-antigravity/antigravity-cli/issues/1088).

To keep a server's command from running, remove the entry: `agy mcp remove <name>`, or delete it from the file that
defines it. For a plugin's server, disable or uninstall the plugin.

## A server that hangs at startup

A stdio server that never answers can hold a turn before the first model request, while `agy models` and
`agy -p /config` return at once. Neither of those shows that a turn will start.

1. Run one prompt with a log file and a time limit:

   ```bash
   agy -p "Reply OK." --log-file agy.log --print-timeout 2m --output-format json
   ```

2. Search the log for `still connecting`. AGY 1.6.4 names the servers it is waiting for:

   ```text
   MCP: 1 server(s) still connecting after 30s: my-server
   ```

3. Remove that entry and run the prompt again. In an interactive session, `/mcp` shows the same state.

The connect limit is 300 seconds by default. Set `timeoutSeconds` on a server to change it.

`doctor` lists the enabled and disabled stdio servers of the user file and of plugins in `stdio_mcp_servers`, and
warns about disabled ones. It does not read workspace files.

## Profiles

`agy` has no flag for another configuration directory. On Windows it follows `USERPROFILE`; setting `HOME` alone
changes nothing. A throwaway profile therefore starts with no servers, plugins, settings or conversations:

```powershell
$real = $env:USERPROFILE
$env:USERPROFILE = "$env:TEMP\agy-profile"
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini" | Out-Null
agy mcp list
$env:USERPROFILE = $real
```

This separates configuration, not identity: the sign-in kept by the operating system's credential store is still
used. It is not a security boundary.

## What the wrapper passes through

An uncontained run gives `agy` your environment, `HOME` and `USERPROFILE` included, without provider API keys and
similar variables. The wrapper reads its own settings from the same home directory, so moving the profile also hides
user settings such as `containment` and `enforcement`.

`CLAUDE_AGY_HOME` moves only where the wrapper looks. It does not move `agy`'s profile.

Under `--contain bwrap` (Linux and WSL2) the CLI gets an [allowlisted environment](../scripts/lib/containment/index.mjs)
that keeps `HOME` and not `USERPROFILE`.
