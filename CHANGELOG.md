# Changelog

## Unreleased

### Fixed

- **Antigravity can call your MCP servers' tools at access `none` again.** Since agy 1.5.26 the model looked a tool up with `read_file` and called it with `call_mcp_tool`, and the hook that keeps every other tool off refused both. cli-funnel now asks agy to declare the run's own tools up front, so the model calls them by name and the hook stays as strict as it was. Checked on agy 1.6.7. See [MCP servers](docs/providers/antigravity.md#mcp-servers).

## 1.3.0

Claude's model list now comes from Claude Code, so a new Claude model shows up when the CLI is updated and no longer needs a cli-funnel release.

### Changed

- **`funnel.models("claude")` asks Claude Code for its models.** It used to read a file in the package, which stopped at Opus 5.5 and Sonnet 5.5. The CLI names its models in the answer to the `initialize` control request, which takes about 0.1 s and runs no model. These entries have `source: "cli"`, in the CLI's order. Models that only the file has follow with `source: "manifest"`, and the file stands in when the CLI gives no list. See [Models](docs/providers/claude.md#models).

### Added

- **Claude Opus 5.6 and Sonnet 5.6** (`claude-opus-5-6`, `claude-sonnet-5-6`) are in the file too, for Claude Code 2.1.354 and newer.
- **The license text is in both npm packages.**

### Fixed

- **The offline lists for Codex and Antigravity match what the CLIs list today**, with GPT-6.3 Astra, GPT-6.2 Astra, GPT-6.2 Sol and Gemini Neon. Codex uses its file only when the CLI cannot list its models. For Antigravity, models that only the file has also follow the CLI's own.
- **A sign-in or sign-out through the funnel refreshes the model list at once.** The list from before could stay for up to 60 seconds, and a CLI can list other models once it is signed in.

## 1.2.0

This release follows a conversation as it fills the model's window: a run says when the CLI summarised it, how full it is, and can have it summarised on request. An error for a conversation that is too long now has its own code, which may need a change where you compare codes.

### Added

- **A run says when the CLI shortened the conversation, and how full it is.** Claude Code and Codex summarise a long conversation by themselves, and until now a run gave no sign of it. The new `compaction` event marks the start and the end, with the tokens before and after when the CLI gives them, and `context` gives the size of the conversation and of the model's window after each answer. `result.compactions` and `result.context` hold them, and so does a turn of `useRun`. See [Long conversations](docs/run-options.md#long-conversations).
- **`compact: true` shortens a saved conversation now.** It takes a `sessionId` and no message, on Claude Code (`/compact`) and Codex (`thread/compact/start`). `capabilities.compact` says which providers take it, and the others refuse it with `unsupported`.
- **A conversation that is too long has its own error code, `context-full`**, on Claude Code, Codex and the Anthropic, OpenAI, Gemini and OpenAI-compatible APIs. Before, the code was the HTTP status, `cli-failed` or nothing, so code that compares it with those values for this error needs a look.

### Fixed

- **Codex `usage` no longer counts a compaction twice.** After a compaction Codex sends its estimate of the shorter conversation in the same notification as a model call's tokens, and cli-funnel added it to the run's total.

## 1.1.0

This release adds `providerOptions.claude.strictMcp`, which keeps the user's MCP servers out of a run, and fixes the findings of a quality audit on 2026-12-17. One change may affect setups that relied on it: a handler without a token no longer accepts a LAN or tailnet IP address as `Host`. That is a security fix, and the steps under "Migrating from 1.0.0" cover the setups it affects.

### Added

- **`providerOptions.claude.strictMcp` starts only the run's own MCP servers**, at every access level. It passes `--strict-mcp-config`, which only access `none` did before, so a run that reads untrusted content can keep the user's MCP servers and the claude.ai connectors from starting. A tool deny such as `mcp__*` kept the model away from their tools, but the servers still started. Servers from `mcpServers` and `mcpConfig` still start (#190).

### Changed

- **Breaking: without a token, a LAN or tailnet IP address is refused as `Host`.** 1.0.0 accepted any IP literal, which kept DNS rebinding out but let a browser or a plain `curl` on any machine of the network start runs. The shipped Next.js example sets no token and `next dev` listens on every interface, so on café Wi-Fi any other machine could send `POST /api/funnel/run` with `access: "full"` to it. Those requests now get a 403. The check is still not authentication: a client that connects directly can send `Host: localhost`, so an app that other machines can reach needs a token or a bind to `127.0.0.1`. Loopback, `tailscale serve` names and `allowedHosts` are still accepted, and `allowedHosts` now takes IP addresses too. `serve` is unchanged unless you reached it through an IP address, since it already needs a token to listen past loopback.

### Fixed

- **Ctrl-C, SIGTERM and SIGHUP stop the CLI a command started.** `run`, `mcp` and `serve` without a run log exited on a signal without stopping the process group of the CLI they had started, so Claude Code or Codex, and the shell commands and MCP servers they ran, kept going in the background. Every command now exits through its exit hook, which kills those groups, with exit code 130, 143 or 129. `docker stop` no longer waits 10 seconds either, since Node as PID 1 now answers SIGTERM.
- **The MCP server's `run` stops after 30 minutes**, the same default as `serve`. Before, a CLI that never answered held the calling agent's tool call forever. `createMcpServer` takes `timeoutMs` to change it, and 0 turns the limit off.
- **A `sessionId` that starts with `-` can no longer add a flag to the CLI.** Claude Code, Cursor Agent and Antigravity got the id as a separate argument after `--resume` or `--conversation`, and their parsers read a following `-` value as a new flag, so `sessionId: "--dangerously-skip-permissions"` turned into that flag. The id now goes in one argument (`--resume=<id>`, `--conversation=<id>`). Checked live on Claude Code 2.1.339 and agy 1.5.32: a normal id still resumes, and Claude Code reads `--resume=--dangerously-skip-permissions` as an unknown session id.
- **The server token no longer reaches the CLIs.** `CLI_FUNNEL_TOKEN` was copied into every CLI's environment, and from there into the shell commands and MCP servers it ran, so an agent that ran `env` could read a credential for the server. It is now left out.
- **Codex 0.174 and newer pass the drift check again.** Codex removed the `skill_search` feature in 0.174 rather than renaming it: 0.178 lists it as removed, and no new feature took its place. Access `none` still switches it off, because Codex 0.150 to 0.173 have it on, and 0.178 accepts the setting without a warning. The nightly check now accepts a removed name for such features and reports one only when Codex stops listing it. It also comments on the open drift issue instead of opening a new one every night.
- **With `keepAlive`, a second turn on the same session no longer stops a running one.** When two turns resumed one session in new processes before either reported it, for example a retry or a double submit, the second report closed the first turn's process halfway. The running process now keeps its turn, and the session id finds the process that reported last. Closing the session stops both, and the earlier process closes when its turn ends.
- **`--fs-root /` and `fsRoots: ["/"]` allow every folder.** A root that ends in the separator, such as `/` or `C:\`, refused every folder below it with a 403. On Windows, a root and a folder whose drive letters differ in case, such as `c:\work` and `C:\work\app`, now match.

### Migrating from 1.0.0

1. If you reach a handler or `serve` without a token through a LAN or tailnet IP address, set a token, or add the address to `allowedHosts` (`CLI_FUNNEL_ALLOWED_HOSTS` for `serve` and the playground).
2. `tailscale serve` names such as `devbox.example.ts.net` keep working without either.

## 1.0.0

Antigravity runs over the Agent Client Protocol by default, and token counts follow one convention on every provider.

### Changed

- **Antigravity runs `agy acp` by default.** One process serves a conversation, `sessionId` resumes it by id, the model and thinking levels come from the account's session, `system` goes in the session's system prompt slot, and images are accepted. `providerOptions.antigravity.transport: "print"` keeps the 0.9.x way, one `agy --print` process per turn. The default needs agy 1.5.0 or newer. See [Antigravity](docs/providers/antigravity.md#transports).
- **`usage.inputTokens` includes the cached part on Antigravity**, as on the other providers. agy leaves its cache reads out of its own input count, so 0.9.x reported 3,571 input tokens where Claude Code, Codex and Cursor Agent would report 20,176 with `cachedInputTokens: 16605`. `totalTokens` is `inputTokens + outputTokens` everywhere, and the `Usage` type now says so.
- **Antigravity's capabilities.** `images: true`, `system: "native"` and `schema: "prompt"`. Over ACP there is no schema field, so `responseSchema` is asked for in the prompt and cli-funnel parses the reply. `print` still passes `--json-schema`.
- **Antigravity lists an `xhigh` effort** on the models that have one. 0.9.x did not group those ids into a model.
- A quota or rate limit that agy reports over ACP becomes a `limit` event with `resetAt`, then an `error`.

- **Antigravity `none` runs read less of the user's setup.** Over ACP they start with a private `--gemini-dir`, so the user's MCP servers do not start and the skills in `~/.gemini/config/skills` and the global `GEMINI.md` are not read. The user's skills can still reach the model from `~/.claude/skills`, `~/.codex/skills` and `~/.agents/skills`, which agy reads whatever the Gemini folder is (see [Antigravity](docs/providers/antigravity.md)). On `print` the servers still start, and every call to them is refused. Both transports run in a folder that is the root of its own git repository, so the `AGENTS.md` and `.agents/` of a repository above it are not read.
- **MCP server values are masked wherever they show up.** Every header value and env value of a caller's `mcpServers`, whatever its name, and the password and the long query values of a server URL, are masked in events, raw events, the run log and error text.
- **A tool that fails at `none` without being refused stops the run.** On Antigravity and Cursor Agent, a forbidden call that ends in an error stops the run unless the error is the hook's or the permission answer's refusal, and so does a forbidden call that started and never ended by the end of the turn.
- **Antigravity takes MCP servers at `none` only off Windows.** On Windows the run is refused with `unsupported` until a live run there shows the deny hook working. `none` without servers is unchanged there, and `docs/access-levels.md` says it is unverified.
- **A run's folder at `none` is kept and put right every turn.** It is marked as in use and its hook file is rewritten before each turn, so another process's sweep cannot remove it from under a live session. A run that fails before agy starts removes its folder.
- **Two caller server names where one is the other followed by `__` are refused** (`a` and `a__b`), since `mcp__a__b__c` would belong to either on Claude Code.
- **A run's folder at `none` is locked while a turn puts it back and while the sweep checks and removes it**, so a sweep cannot remove a folder that a turn has just marked as in use. A turn aborted while its folder is being put back ends as cancelled without sending the prompt.
- **A `call_mcp_tool` call that has not said which server it is for keeps its `tool.start` back** until it does, so the start carries `mcp`. The error text of an allowed MCP call is never reported as a denial.
- **A caller's Codex server named like one in the user's config is refused** on every path, and `noToolsConfig` itself refuses it.
- **`none` runs of Antigravity and Cursor Agent drop `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR` and `GIT_CEILING_DIRECTORIES`** from the child's environment.
- **A refusal at `none` is told by text agy or cli-funnel writes, not by a tool's output.** Over ACP a tool's own output is never read as the hook's refusal: only the hook's exact text, our permission answer, or a failure with nothing in it counts.

### Added

- **`persist: false`** keeps a one-shot run out of the tool's saved history. It works on Claude Code (`--no-session-persistence`), Codex (an ephemeral thread) and the providers that keep history in cli-funnel's store, and `capabilities.ephemeral` says which. Cursor Agent and Antigravity have no way to skip saving and refuse the run with `unsupported`. It cannot be resumed, so it takes no `sessionId`. See [Runs that are not saved](docs/run-options.md#runs-that-are-not-saved).
- **`workspaceName`** (lowercase letters, digits, `_` and `-`, up to 40) gives an app its own folder for the access `none` runs of Cursor Agent and Antigravity, so its chats do not pile up in one folder shared by every app.

- **`mcpServers` at access `none`.** The model can call the tools of the servers you attach and nothing else: every built-in tool and every server of the user's own config stays off, and calls to your tools run without asking. `capabilities.mcpServersAtNone` lists the kinds (`http` and `stdio` on Claude Code, Codex and Antigravity over ACP). Cursor Agent cannot do it and refuses `mcpServers` at `none`. Verified live with a server that has one tool, a prompt that also asks for a file read and a shell command, and a check that only the tool ran. On Antigravity the servers go to agy under names with a random part for the run, a fixed deny hook that needs no script and is shown to work before the run starts lets through only the tools of those names, the user's own servers do not start (ACP), and a run stops with an error if a tool that should have been refused finishes. The generic `call_mcp_tool` is refused for every server there. See [Only your tools, at `none`](docs/run-options.md#only-your-tools-at-none).
- **`tool.start` carries `mcp: { server, tool }`** for a call to one of the run's `mcpServers`, whatever name the CLI gives the tool, and `RunResult.toolCalls` has the same field.

### Migrating from 0.9.x

1. Update agy to 1.5.0 or newer, or set `providerOptions.antigravity.transport: "print"` to stay on the old transport. `provider.detect()` says in `detail` when agy is too old.
2. If you add `cachedInputTokens` to `inputTokens` for Antigravity, stop: it is already in. Fresh input is `inputTokens - (cachedInputTokens ?? 0) - (cacheCreationInputTokens ?? 0)`.
3. If you use `forwardSubagentText` or `forwardSubagentTools` on Antigravity, set `transport: "print"`. The ACP transport refuses them with `unsupported`.
4. A run with `apiKey` on Antigravity uses `print` unless you say otherwise. `transport: "acp"` with `apiKey` fails with `unsupported`.
5. Antigravity no longer sends `access.reduced` at `full`. A session started with `--dangerously-skip-permissions` still reports mode `default` over ACP, so there is nothing to compare.
6. `providerOptions.claude.ephemeral` and `providerOptions.codex.ephemeral` still work. `persist: false` is the same thing for every provider.
7. `none` used to refuse `mcpServers` and run with no MCP at all. It now accepts them where `capabilities.mcpServersAtNone` lists the kind, so a caller that relied on the refusal needs to stop passing the servers. A caller server whose name starts with `clifunnel` and a `toolTimeoutSec` on an Antigravity ACP server are refused. A `workspaceName` must be lowercase.
8. Check code that reads `capabilities.schema === "native"` or `capabilities.images === false` for Antigravity.
