# Shell recipes

`npx cli-funnel run <provider> <model> [prompt]` sends one prompt to a CLI and prints the answer. This page has commands you can paste into a terminal, a git hook or a cron job. Every output below was copied from a real run.

The recipes use `--access none`, which keeps a run to text in and text out: no tools, no file edits, and on Claude Code a much smaller prompt, because the user's CLAUDE.md, hooks and skills stay out. The default for `run` is `accept-edits`.

## Read the prompt from stdin

With no prompt after the model, or a single `-`, `run` reads the prompt from stdin. Words after the model replace stdin, so put the instruction in `--system` when you pipe something in.

```bash
git diff --staged | npx cli-funnel run claude claude-haiku-5-5 --access none --quiet \
  --system "Write a one-line commit message for this diff. Reply with the message only."
```

```text
Add timeout parameter to fetch() to prevent indefinite hangs
```

`--quiet` prints the final text once instead of streaming it. The session id always goes to stderr, so stdout holds only the answer.

## Get JSON a script can read

`--schema` takes a JSON Schema file, asks for an answer in that shape and prints only the answer. Claude Code, Codex and Antigravity on `print` have the vendor enforce the schema. Cursor Agent and Antigravity over ACP only ask for it in the prompt, and cli-funnel does not validate the answer, so check the fields before you act on them. Save this as `review.json`:

```json
{
  "type": "object",
  "properties": {
    "verdict": { "type": "string", "enum": ["ok", "bug"] },
    "reason": { "type": "string" }
  },
  "required": ["verdict", "reason"],
  "additionalProperties": false
}
```

```bash
git diff --staged | npx cli-funnel run codex gpt-6-luna --access none \
  --system "Review this diff." --schema review.json
```

```json
{"verdict":"bug","reason":"The new slice starts one element earlier, so `last_items(items, n)` returns up to `n + 1` items instead of the last `n`. For example, `last_items([1, 2, 3], 2)` now returns `[1, 2, 3]`."}
```

Add `| jq -r .verdict` to print `bug` or `ok`. To stop a pre-commit hook on anything but `ok`, end the pipeline with `jq -e` instead, which exits with 1 when the expression is false. When the CLI returns no JSON answer, `run` exits with 1 and says why on stderr, and `set -o pipefail` makes that failure stop the hook too, because a pipeline otherwise returns only the status of its last command. Write the hook in Bash, which has `pipefail`:

```bash
#!/usr/bin/env bash
set -o pipefail
git diff --staged | npx cli-funnel run codex gpt-6-luna --access none --quiet \
  --system "Review this diff." --schema review.json | jq -e '.verdict == "ok"' > /dev/null
```

`--json` prints the whole result object instead, with usage and the session id.

## Ask two CLIs the same question

Only the provider and the model change:

```bash
for m in "claude claude-haiku-5-5" "codex gpt-6-luna"; do
  echo "== $m"
  npx cli-funnel run $m --access none --quiet "Name one risk of storing dates as strings. One sentence." 2>/dev/null
done
```

```text
== claude claude-haiku-5-5
Dates stored as strings can sort, compare, and filter incorrectly, because a format like "3/12/2026" or "2026-12-3" is not guaranteed to order the way the actual date does, and nothing stops invalid values such as "2026-02-31" from being saved.
== codex gpt-6-luna
String dates can sort incorrectly unless they use a consistent, sortable format.
```

## Attach an image

`--image` attaches a PNG, JPEG, WebP or GIF. Repeat it for more images. Cursor Agent takes no images, see [Run options](run-options.md).

```bash
npx cli-funnel run claude claude-haiku-5-5 --access none --quiet --image screenshot.png "Write alt text for this image in one sentence."
```

## Continue a conversation

`run` prints `session <id>` on stderr. Pass the id to `--session` to send the next turn in the same conversation:

```bash
npx cli-funnel run claude claude-haiku-5-5 --access none --session 3b4598e9-aad1-4c6f-a5eb-2861f5209418 "Now divide that by 17."
```

The CLIs keep their own sessions. For API providers and model servers, cli-funnel stores the history in `~/.local/state/cli-funnel/sessions`.

## Other commands

```bash
npx cli-funnel doctor          # which CLIs are installed, their versions, whether each is signed in
npx cli-funnel models codex    # the models a provider offers today
npx cli-funnel login codex     # starts the CLI's own sign-in
npx cli-funnel update claude   # runs the CLI's own update
npx cli-funnel serve           # the HTTP server, see serve.md
npx cli-funnel mcp             # the MCP server on stdio, see mcp.md
```

`npx cli-funnel help` lists every command and flag, including `--effort`, `--max-tokens`, `--timeout` and `--opt`. The [quickstart](quickstart.md#run-from-a-terminal) explains the output flags in a table.

## Environment variables

Nothing is required. cli-funnel reads no `.env` file, so set these in the environment of the process that starts it. [`deploy/compose.env.example`](../deploy/compose.env.example) lists the two that the Docker Compose setup needs.

| Variable                       | Default                         | What it does                                                                                             |
| ------------------------------ | ------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `CLI_FUNNEL_TOKEN`             | none                            | Token the server requires as `Authorization: Bearer <token>`. Needed to bind past localhost.             |
| `CLI_FUNNEL_ALLOWED_HOSTS`     | localhost and `tailscale serve` | Extra host names or IP addresses the server accepts, comma-separated. `.example.com` matches subdomains. |
| `CLI_FUNNEL_OPENAI_COMPATIBLE` | none                            | JSON list of OpenAI-compatible servers, such as LM Studio. Each becomes `openai-compatible:<id>`.        |
| `CLI_FUNNEL_NO_SHELL_PATH`     | off                             | Set to `1` to skip reading the PATH from your login shell.                                               |
| `CLI_FUNNEL_<BINARY>_BIN`      | found on the PATH               | Path to one CLI. `<BINARY>` is `CLAUDE`, `CODEX`, `AGENT` or `AGY`.                                      |

Apps started from the macOS Dock or a Linux desktop launcher get a minimal PATH. cli-funnel reads the PATH from your login shell once, searches it for the CLIs and passes it to every CLI it starts, so CLIs installed through nvm, asdf, pnpm or Homebrew work from a GUI app.
