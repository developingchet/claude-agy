# Model selection

## What `agy` accepts

`agy models` prints one model per line, a slug and a display name separated by a tab:

```text
gemini-4-neon-high	Gemini Neon (High)
gemini-4-hydrogen-low	Gemini Hydrogen (Low)
```

The list depends on the CLI version and the signed-in account, so read it instead of copying slugs from elsewhere.
`agy --model` takes a slug, a display name, or a slug without its effort suffix (`gemini-4-neon`, optionally with
`--effort`). It does not take family names: `--model neon` fails with `invalid model selection`. A slug suffix that
disagrees with `--effort` fails the same way. These forms describe AGY 1.6.4.

## What the wrapper accepts

`run --model` takes everything above and also family names. It resolves in this order and stops at the first match:

1. A slug, ignoring case.
2. A display name, ignoring case and repeated spaces.
3. A slug without its effort suffix, such as `gemini-4-neon`.
4. A family name: `flash`, `pro`, `neon`, `carbon`, `argon`, `hydrogen`, `orchestrator`, `opus`, `sonnet` or `gpt`.
   A vendor prefix and an effort are allowed (`gemini-neon`, `neon-low`, `neon (High)`).

A name containing a digit is never matched as a family, so `neon 3.1` cannot turn into a newer model.

For steps 3 and 4 the highest version number wins, ignoring trailing release dates. Within that version the wrapper
takes the requested effort, then `high`, no suffix, `medium`, `xhigh`, `max` and `low`, in that order. If the
requested effort does not exist, the pick's suffix disagrees with it and the run exits `1`.

A resolved name is reported in `warnings` as `Resolved model "neon" -> "gemini-4-neon-high" (family_alias)`.

| Case | Result |
| --- | --- |
| Family name with no model in the list | Exit `14` (`MODEL_UNAVAILABLE`) before `agy` starts a turn |
| Other name that matches nothing | Passed to `agy` unchanged, which refuses it (exit `14`) |
| Model suffix and `--effort` disagree | Exit `1` (`USAGE_ERROR`) |
| Model suffix and the configured `default_effort` disagree | The suffix wins, with a warning |

## `models` output

`node scripts/agy.mjs models` (`/agy-models`) returns the list as JSON:

```json
{
  "ok": true,
  "status": "SUCCESS",
  "exit_code": 0,
  "models": [{ "slug": "gemini-4-neon-high", "name": "Gemini Neon (High)" }],
  "cached": false,
  "raw": "..."
}
```

`raw` is the CLI's own output, and `null` when the list comes from the cache.

## Model list cache

The list is kept in `models-cache.json` in the plugin's cache directory and used for 24 hours while its fingerprint
matches. The fingerprint covers the `agy` binary's path, size and modification time and the contents of
`~/.gemini/antigravity-cli/settings.json`, so updating or replacing `agy`, or changing a setting, discards the list.

Signing in with another account changes neither. Run `models --refresh` then.

A family name reads `agy models` when there is no usable cache. Any other name is resolved only against a cache that
already exists, and otherwise goes to `agy` as written.

## Across AGY versions

Slugs, display names and efforts come from the installed CLI; the wrapper fixes only the family words above. Minimum
versions for Auto mode are in the [README](../README.md#prerequisites), and the tested build is in the
[compatibility page](compatibility.md).
