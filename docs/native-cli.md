# Native `agy` print mode

How to call the Antigravity CLI directly, without this plugin's wrapper. Google documents the flags in
[headless mode](https://antigravity.google/docs/cli/headless) and the
[CLI reference](https://antigravity.google/docs/cli/reference). Those pages do not cover image input or piped text in
print mode; the statements about both describe AGY 1.6.4 on Windows and can change with any release.

## One prompt

`-p`, `--print` and `--prompt` run one prompt and exit. The prompt is the flag's value, so a bare `agy -p` fails with
`flag needs an argument`.

```bash
agy -p "Summarize the failing test in ./tests/parser.test.ts" \
  --model gemini-4-carbon-medium --output-format json --print-timeout 5m
```

| Flag | Effect |
| --- | --- |
| `--model <slug or display name>` | Model for this run. See [model selection](models.md). |
| `--effort <level>` | `low`, `medium`, `high`, `xhigh` or `max`, depending on the model. |
| `--output-format <format>` | `text` (default), `json` (one object when the run ends) or `stream-json` (one event per line). |
| `--mode <mode>` | `plan`, `accept-edits` or `auto`. |
| `--print-timeout <duration>` | Time limit. The default `0s` waits until the turn completes. |

## Images

Put `@` and the file's path in the prompt. Run from the directory that holds the image, or add its directory with
`--add-dir`.

```bash
agy -p "@screenshot.png What error does this dialog show?" \
  --model gemini-4-hydrogen-low --output-format json
```

The same prompt works through the wrapper:

```bash
printf '%s' '@screenshot.png What error does this dialog show?' > prompt.txt
node scripts/agy.mjs run --read-only --model gemini-4-hydrogen-low --prompt-file prompt.txt --cwd "$PWD"
```

There is no image flag, and `--input-format stream-json` accepts `text` content blocks only. Pasting an image with
Ctrl+V works in the interactive prompt, not in print mode.

## Standard input

With the default `--input-format text`, piped text is not part of the prompt:

```bash
echo "The codeword is PELICAN." | agy -p "What is the codeword?"   # the model never sees PELICAN
```

Put the text in the prompt argument, name a file with `@`, or send the prompt itself on stdin as stream-json, one
message per line:

```bash
printf '%s\n' '{"event":"user","message":{"content":"Reply with the word ready."}}' \
  | agy --input-format stream-json --output-format stream-json
```

The wrapper takes a prompt from `--prompt-file`, `--stdin` or `--prompt` and sends it to `agy` this way.

## Settings

Persistent settings are in `~/.gemini/antigravity-cli/settings.json`
([settings reference](https://antigravity.google/docs/settings)).

- `agy -p /config --output-format json` prints the settings in effect without using model quota.
- `--settings '<json or file>'` overrides keys for one session and saves nothing:

  ```bash
  agy -p /config --settings '{"agentMode":"plan"}' --output-format json
  ```

The wrapper generates `--settings` itself and refuses one passed by the caller.
