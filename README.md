<p align="center">
  <img src="docs/assets/icon.svg" width="80" height="80" alt="">
</p>

<h1 align="center">cli-funnel</h1>

<p align="center">
  Run Claude Code, Codex, Cursor Agent and Antigravity from code, the shell or any OpenAI SDK.<br>
  Runs use the CLI's own subscription unless you give it an API key.
</p>

<p align="center">
  <a href="https://github.com/SuperTost100/cli-funnel/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/SuperTost100/cli-funnel?label=release&color=f59e0b"></a>
  <a href="https://www.npmjs.com/package/cli-funnel"><img alt="npm version" src="https://img.shields.io/npm/v/cli-funnel?color=f59e0b"></a>
  <a href="https://github.com/SuperTost100/cli-funnel/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/SuperTost100/cli-funnel/ci.yml?branch=main&label=checks"></a>
  <img alt="CodeRabbit Pull Request Reviews" src="https://img.shields.io/coderabbit/prs/github/SuperTost100/cli-funnel?link=https%3A%2F%2Fcoderabbit.link%2Ftost">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-f59e0b"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="docs/cli.md">Shell recipes</a> ·
  <a href="#documentation">Documentation</a>
</p>

```bash
npx cli-funnel run claude claude-haiku-5-5 --access none "What is 17 times 23? One short sentence."
npx cli-funnel run codex gpt-6-luna --access none "What is 17 times 23? One short sentence."
```

```text
17 × 23 = 391.
session 3b4598e9-aad1-4c6f-a5eb-2861f5209418
17 times 23 is 391.
session 01a23e0c-e46f-7b92-b4d6-1a1c79b6214c
```

## Install

You need Node 22 or newer and at least one of the CLIs signed in.

```bash
npm install cli-funnel
npx cli-funnel doctor
```

`doctor` lists the CLIs it found, their versions and whether each one is signed in.

## Use it from the shell

`run` reads the prompt from stdin when no prompt follows the model, so a diff can go straight in. `--access none` keeps the run to text in and text out, with no tools and no file edits.

```bash
git diff --staged | npx cli-funnel run claude claude-haiku-5-5 --access none --quiet \
  --system "Write a one-line commit message for this diff. Reply with the message only."
```

```text
Add timeout parameter to fetch() to prevent indefinite hangs
```

Add `--schema review.json` to ask for JSON in that shape and print only the answer, ready for `jq` in a git hook or a CI step. Claude Code and Codex enforce the schema, but Cursor Agent and Antigravity over ACP only ask for it in the prompt, so check the fields before a script acts on them. [Shell recipes](docs/cli.md) has that example in full, the same prompt on two CLIs, images, sessions and every flag.

## Use it from code

```ts
import { createFunnel } from "cli-funnel";

const funnel = createFunnel();
const result = await funnel.run({
  selection: { provider: "codex", model: "gpt-6-luna", cwd: "/path/to/project", access: "accept-edits" },
  prompt: "Find the bug in src/parse.ts and fix it",
});

result.text;   // the answer
result.usage;  // { inputTokens, outputTokens, ... }
```

Change `provider` and `model` to switch CLIs. Nothing else in the call changes. The [quickstart](docs/quickstart.md) covers streaming, picking a model and approving actions.

## Use it from another language or agent

`cli-funnel serve` starts an OpenAI-compatible server on `127.0.0.1:4747` that answers only your own machine by default. Model ids look like `<provider>/<model>`.

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:4747/v1", api_key="unused")
client.chat.completions.create(
    model="claude/claude-sonnet-5",
    messages=[{"role": "user", "content": "Explain src/main.py"}],
)
```

`cli-funnel mcp` is an MCP server, so one agent can call another as a tool. `claude mcp add cli-funnel -- npx cli-funnel mcp` lets Claude Code ask Codex for a second opinion. Runs over MCP are capped at access `none` unless you start it with `--max-access`. See [Run the server](docs/serve.md) and [MCP server](docs/mcp.md).

## What cli-funnel handles for you

**Keep one integration for four CLIs.** Each CLI has its own flags, event format, login command and model list. cli-funnel returns one event stream and one result shape for all of them, and keeps each CLI's details in one folder.

**Pay with the subscription you have.** It starts the real binary, so runs count against the CLI's own login. An API key in the environment, such as `ANTHROPIC_API_KEY`, or in `apiKey` takes precedence and bills that API account. cli-funnel has no account, no telemetry and no server of its own.

**Mix in API keys and local models.** The same call reaches the Anthropic, OpenAI and Gemini APIs with a key, Ollama, and any OpenAI-compatible server such as LM Studio.

**Set the limits in one object.** Model, reasoning effort, fast mode, folder and access level live in a `Selection`. A supervised run asks you to approve each action, where the CLI supports it. Model ids are concrete and versioned, so a run always says which model answered.

**Stay honest about what each CLI can do.** When a CLI cannot enforce an access level headlessly, cli-funnel does not offer it. [Concepts](docs/concepts.md#what-each-cli-can-do) has the table.

**Build a picker.** `cli-funnel-react` has hooks, a model picker, a sign-in panel and an approval prompt. Sign-in, sign-out and update pass through to each CLI. See [UI components](docs/ui.md).

## Before you build on it

Runs inherit the user's CLI setup. Claude Code loads the user's CLAUDE.md, hooks and skills, so a one-line prompt can cost about 20k input tokens, and access `none` skips all of that. Provider terms decide what you may build on a subscription, so read [Terms and limits](docs/tos-notes.md) before you ship a product. [Concepts](docs/concepts.md#known-limits) lists the other limits.

## Build from source

You need npm and Node 22.22.2 or a later 22.x, 24.15.0 or a later 24.x, or Node 26 or newer, the minimums of the locked dev dependencies.

```bash
git clone https://github.com/SuperTost100/cli-funnel.git
cd cli-funnel
npm ci              # installs every package in the workspace
npm run build       # builds cli-funnel, cli-funnel-react and the playground
npm run typecheck
npm test            # unit tests against recorded CLI output, no logins needed
```

`CLI_FUNNEL_LIVE=1 npm test` also runs live tests against your installed CLIs and spends a few tokens.

## Documentation

| Read this                                                  | To learn                                                              |
| ---------------------------------------------------------- | --------------------------------------------------------------------- |
| [Quickstart](docs/quickstart.md)                           | Install, run, stream and approvals                                    |
| [Shell recipes](docs/cli.md)                               | Pipes, JSON answers, images, sessions and every `run` flag            |
| [Concepts](docs/concepts.md)                               | How the parts fit together, what each CLI can do, known limits        |
| [Selection](docs/selection.md)                             | The settings object, model lists and validation                       |
| [Access levels](docs/access-levels.md)                     | What each CLI can enforce                                             |
| [Run options](docs/run-options.md)                         | System prompt, images, JSON answers and the output limit              |
| [Live sessions](docs/sessions.md)                          | Keep Claude Code and Codex running between turns, steer and fork      |
| [Sign-in and updates](docs/auth-and-updates.md)            | Passing login and update through to each CLI                          |
| [UI components](docs/ui.md)                                | Hooks, picker, login panel and approvals                              |
| [Run the server](docs/serve.md)                            | Config file, folders, CORS, run log, Docker Compose and systemd       |
| [OpenAI compatibility](docs/openai-compat.md)              | The `/v1` endpoints, model ids, mapping and limits                    |
| [API keys](docs/api-keys.md)                               | The Anthropic, OpenAI and Gemini providers that use a key             |
| [MCP server](docs/mcp.md)                                  | Call a provider as a tool from Claude Code, Codex or Cursor           |
| [Providers](docs/providers/claude.md)                      | One page per provider, from Claude Code to OpenAI-compatible servers  |
| [Feedback reports](docs/feedback.md)                       | Report a result through Codex, or each vendor's manual channel        |
| [Adding a provider](docs/adding-a-provider.md)             | What a new provider has to implement                                  |
| [Keeping up with CLI changes](docs/maintenance.md)         | New models, changed flags and the nightly check                       |
| [Terms and limits](docs/tos-notes.md)                      | What provider terms mean for a product built on a subscription        |
| [Integrating with an AI assistant](docs/ai-integration.md) | Ordered steps with a check for each, plus `llms.txt` and `AGENTS.md`  |

## License

cli-funnel is MIT licensed. See [LICENSE](LICENSE).
