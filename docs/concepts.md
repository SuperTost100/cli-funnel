# Concepts

## What cli-funnel does

Claude Code, Codex, Cursor Agent and Antigravity each run headless with their own flags, event formats and login commands. cli-funnel starts the real CLI binary as a child process, translates its output into one event format, and gives you one way to sign in, update and pick settings.

The same interface also covers providers that spawn nothing: the Anthropic, OpenAI and Gemini APIs with a key, an Ollama server, and any OpenAI-compatible server. They have no machine access, so `access` and `cwd` do not apply to them.

Because the real binary runs, the work counts against the subscription that CLI is signed in to. cli-funnel never reads or copies OAuth tokens. It never calls a provider's private endpoints. It does not pass `claude --bare`, which would disable subscription login.

## The pieces

A **provider** wraps one CLI. It knows the binary name, how to build flags from a selection, how to parse the output, and how to sign in and update.

A **selection** is one plain object with everything a user chooses: provider, model, reasoning effort, context window, fast mode, project folder and access level. Your UI produces it. You can also write it by hand and hardcode it. See [Selection](selection.md).

An **event** is one step of a run: `session`, `text.delta`, `reasoning.delta`, `tool.start`, `tool.end`, `approval.request`, `question.request`, `plan`, `file.change`, `usage`, `context`, `compaction`, `retry`, `limit`, `access.reduced`, `warning`, `done`, `error`. Every provider emits the same event shapes. `text.delta` carries everything the agent says to the user, including the short notes it writes between tool calls, on Claude Code and Codex alike. The final answer is `result.text`. `reasoning.delta` is only the model's thinking. `plan`, `file.change`, `question.request`, `context` and `compaction` come only from providers whose `capabilities` list them. The last two say how full the conversation is and when the CLI shortened it, see [Long conversations](run-options.md#long-conversations). `access.reduced` follows `session` when the CLI started with less access than the level asked for, see [Access levels](access-levels.md#when-the-cli-starts-with-less-access). `warning` is a notice from the CLI that is not an error, in its own words, such as a setting it replaced or a deprecated flag. `result.warnings` lists them in order. A run that waits for a slot under `maxConcurrentRuns` also gets `queue.position`. A run with `verbose: true` also gets `raw` events with what the provider received, the CLI's output lines or the HTTP responses and chunks, for debugging.

A **result** is what `funnel.run()` resolves to once the events are folded together. It is shaped like an API response.

## Capabilities

The CLIs do not all support the same things, and cli-funnel does not pretend they do. Each provider declares its capabilities: the access levels it can enforce, and whether it has effort, context window and fast mode settings. A selection that asks for something unsupported fails validation with a message that names the limit. UIs read the same declaration and hide controls that would do nothing.

## What each CLI can do

| Feature                          | Claude Code | Codex | Cursor Agent  | Antigravity                        |
| -------------------------------- | ----------- | ----- | ------------- | ---------------------------------- |
| No tools (`none`)                | yes         | yes   | yes           | yes                                |
| Supervised (approve each action) | yes         | yes   | no            | no                                 |
| Accept edits                     | yes         | yes   | no            | yes                                |
| Auto                             | yes         | yes   | yes           | no                                 |
| Full access                      | yes         | yes   | yes           | yes                                |
| Reasoning effort                 | yes         | yes   | yes           | yes                                |
| Fast mode                        | no          | yes   | yes           | no                                 |
| Live model list                  | no, bundled | yes   | yes           | yes                                |
| Resume a conversation            | yes         | yes   | yes           | yes                                |
| Report and start a compaction    | yes         | yes   | no            | no                                 |
| System prompt                    | yes         | yes   | in the prompt | yes (session)                      |
| Image input                      | yes         | yes   | no            | over ACP only                      |
| JSON schema output               | yes         | yes   | in the prompt | prompt on ACP, enforced on `print` |
| Sign-in from your UI             | link        | link  | link          | terminal handoff                   |

Every "no" in this table is a limit of the CLI, not of cli-funnel. cli-funnel does not fake a feature. When a CLI cannot enforce something headlessly, the option is not offered. [Access levels](access-levels.md) explains each gap. Two exceptions apply to the access rows. A project folder's own settings can allow commands without asking at `supervised`, see [When the folder carries its own settings](access-levels.md#when-the-folder-carries-its-own-settings). At `none`, the tools of the `mcpServers` you pass stay on and run without asking, see [Only your tools, at `none`](run-options.md#only-your-tools-at-none).

Claude Code is the only CLI with a selectable context window. Models that run at 200k by default, such as `claude-opus-4-6`, offer a 1M variant, and the picker shows the choice for them. Newer Claude models already run at 1M.

## Two integration paths

Use the library in a Node, Bun or Electron process. Or run `cli-funnel serve` and talk to it over HTTP. The server exposes the funnel routes for UIs and OpenAI-compatible endpoints for existing SDKs.

## Known limits

Runs inherit the user's own CLI setup. Claude Code loads the user's CLAUDE.md, hooks and skills, so a one-line prompt can cost about 20k input tokens. Access `none` skips all of that on Claude Code and cuts most of it on Codex. On Cursor Agent and Antigravity it blocks every built-in tool but saves no tokens. The tools of the `mcpServers` you pass are the exception on every CLI that runs them at `none`. Cursor Agent follows the user's Cursor approval settings, and cli-funnel always passes an explicit approval flag so those settings cannot silently widen access.

Fast mode on Claude Code is off because the CLI does not enable it headlessly. Claude Fable 5.1 needs usage credits on a Pro plan.

Sign-in, sign-out and update are written from each CLI's own help output and covered by unit tests. They have not been run against a signed-out account yet, so treat the first real login on each CLI as a test.

Provider terms decide what you may build on a subscription. Read [Terms and limits](tos-notes.md) before you ship a product.
