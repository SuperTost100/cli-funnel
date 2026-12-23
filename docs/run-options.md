# Run options

Besides `selection` and `prompt`, a run takes a few optional fields. They cover what an app needs when it uses a CLI as a plain model: instructions, images, JSON answers, an output limit and sampling.

```ts
const result = await funnel.run({
  selection: { provider: "claude", model: "claude-sonnet-5", cwd: scratchDir, access: "none" },
  system: "You are a physics tutor. Answer in Italian.",
  prompt: "What color is this graph's curve?",
  attachments: [{ type: "image", mediaType: "image/png", data: base64Png }],
  responseSchema: { schema: { type: "object", properties: { color: { type: "string" } }, required: ["color"], additionalProperties: false } },
  maxOutputTokens: 2000,
  sampling: { temperature: 0.2, stop: ["###"] },
});

result.structured; // { color: "rosso" }
```

## What each provider does

| | Claude Code | Codex | Cursor Agent | Antigravity | Anthropic API | OpenAI API | Gemini API | Ollama |
|---|---|---|---|---|---|---|---|---|
| `system` | `--system-prompt` at `none`, `--append-system-prompt` otherwise | `developerInstructions` | put in front of the prompt | the session's system prompt slot over ACP, in front of the prompt on `print` | `system` | a system message | `systemInstruction` | a system message |
| `attachments` | image blocks in the stream-json message | `image` input items | refused | image content blocks over ACP, refused on `print` | image blocks | `image_url` parts | `inlineData` parts | `images` on the message |
| `responseSchema` | `--json-schema` | `outputSchema` | asked for in the prompt | asked for in the prompt over ACP, `--json-schema` on `print` | `output_config.format` | `response_format` | `responseJsonSchema` | `format` |
| `maxOutputTokens` | ignored | ignored | ignored | ignored | `max_tokens` | `max_completion_tokens` | `maxOutputTokens` | `options.num_predict` |
| `cache` | refused | refused | refused | refused | `cache_control` on the system prompt and newest turn | refused | no effect | refused |
| `cachedContent` | refused | refused | refused | refused | refused | refused | `cachedContent` | refused |
| `sampling.temperature` | refused | refused | refused | refused | `temperature` | `temperature` | `generationConfig.temperature` | `options.temperature` |
| `sampling.topP` | refused | refused | refused | refused | `top_p` | `top_p` | `generationConfig.topP` | `options.top_p` |
| `sampling.stop` | refused | refused | refused | refused | `stop_sequences` | `stop` | `generationConfig.stopSequences` | `options.stop` |
| `sampling.seed` | refused | refused | refused | refused | ignored, the API has no seed | `seed` | `generationConfig.seed` | `options.seed` |

When an API provider or model server stops because it hit the output limit, the run ends with `finishReason: "length"` and `text` is cut off. With `responseSchema`, a cut-off answer usually fails to parse and `structuredError` says so. The CLIs never report `length`.

OpenAI-compatible servers send the same fields as the OpenAI API, except `max_tokens` for the output limit. See [OpenAI-compatible servers](providers/openai-compatible.md).

`capabilities.system`, `capabilities.images`, `capabilities.schema` and `capabilities.sampling` say the same thing in code. A run with attachments on a provider without `images`, or with `sampling` on a provider without `sampling`, fails with `unsupported` before the CLI starts.

## Sampling

`sampling` is `{ temperature, topP, stop, seed }`, all optional. Fields you leave out are not sent, so the vendor default applies. A value of `0` is sent as `0`.

cli-funnel does not check values against what a model allows. The vendor does, and its error comes back as an `error` event. Recent Claude models (Opus 4.7 and later, Sonnet 5 and later, Haiku 5.5, Fable, Mythos) reject a non-default `temperature` or `top_p`. OpenAI reasoning models reject `temperature` other than the default. Leave `sampling` out for them.

## Effort on the API providers

Set `selection.effort` to one of the ids in `model.efforts`. The vendor model lists carry no effort data, so `src/providers/efforts.ts` holds a small table by model id:

| Provider | Models with effort | Levels | Request |
|---|---|---|---|
| `anthropic-api` | Opus 4.5 and later, Sonnet 4.6 and later, Haiku 5 and later, Fable, Mythos | `low`, `medium`, `high`, plus `xhigh` and `max` where the model has them | `output_config.effort`, and `thinking: { type: "adaptive", display: "summarized" }` |
| `openai-api` | the o-series (not `o1-mini`, `o1-preview`) and `gpt-5` onward (not chat or search variants) | `low`, `medium`, `high` | `reasoning_effort` |
| `gemini-api` | Gemini 3 and later | `low`, `medium`, `high` (`low`, `high` on Gemini 3 Pro) | `generationConfig.thinkingConfig` with `thinkingLevel` and `includeThoughts` |

A model that is not in the table, such as a release newer than this version, has no effort setting. Pass `allowUnlistedModels: true` to `createFunnel` to skip the per-model check. The effort string then goes to the vendor as you wrote it, so `minimal` or a level added later works.

Thinking text arrives as `reasoning.delta` events. The Anthropic API returns it only when you set an effort, because the newest models hide it by default (`display: "omitted"`). Opus 4.5 takes `effort` but not adaptive thinking, so it sends no thinking text. Gemini 2.5 models take a token budget, not a level, and get no effort setting. Chat Completions does not stream reasoning summaries, so OpenAI sends no `reasoning.delta`.

## Sessions

`sessionId` continues an earlier conversation. Each turn starts a new CLI process unless the funnel keeps processes alive. See [Live sessions](sessions.md), which also covers forking a session and listing Codex threads.

## Long conversations

A CLI shortens ("compacts") a conversation that gets close to the model's window: it writes a summary and goes on from that. Details from early on can be lost then, so an app may want to show when it happened. Claude Code and Codex report it, and they have `capabilities.context` and `capabilities.compact`.

- `{ type: "context", usedTokens, windowTokens? }` says how full the conversation is after each answer of the model. `result.context` holds the last one. It is not the same as `usage`, which adds up every model call of the run. Claude Code names the window at the end of a turn, so the events before that leave `windowTokens` out, unless a live session already knows it.
- `{ type: "compaction", status, trigger, tokensBefore?, tokensAfter?, reason? }` comes once with `status: "started"` and once with `done` or `failed`. `trigger` is `auto` when the CLI decided and `manual` when the run asked. `result.compactions` lists the ends.

A `failed` automatic compaction does not mean the run failed. Claude Code tries one, finds nothing worth cutting (`reason: "too_few_groups"`), and goes on with the conversation as it was. When the conversation really cannot continue, the run ends in an `error` with code `context-full`.

To shorten a conversation now, run with `compact: true` and its `sessionId`:

```ts
const { compactions } = await funnel.run({ selection, sessionId, compact: true });
```

The run takes no `prompt`, `messages`, `attachments` or `responseSchema`, and it costs a model call that reads the whole conversation. It keeps the session id, and fails when nothing was shortened. Cancel it, queue it and set a deadline as for any run. `funnel.steer` is refused while it runs. With `providerOptions.claude.forkSession` the short conversation is the fork's, under the new session id, and the one it forks from stays as long as it was.

Claude Code does not say how many tokens the summary took, so `usage` is missing from such a run.

| Provider | `context` and `compaction` | `compact` | `context-full` |
|---|---|---|---|
| Claude Code | yes | `/compact` | the turn's `terminal_reason` is `prompt_too_long`, `blocking_limit` or `rapid_refill_breaker` |
| Codex | yes | `thread/compact/start` | the error kind is `contextWindowExceeded` |
| Cursor Agent | no: its output has no message for it | no | no |
| Antigravity | no | no | no |
| Anthropic, OpenAI and Gemini APIs, OpenAI-compatible servers | no: nothing is shortened, and a run is one request, so `usage` says how full the conversation is | no | the API's answer says the request is too long |
| Ollama | no | no | no: the server cuts the conversation without an error |

Antigravity has a `/compact` command of its own. cli-funnel does not use it yet, because it has not been checked against a real run.

What survives differs. The instructions in `system` are sent again after a compaction on both CLIs. Codex 0.166 also keeps the newest messages as they were written, up to a budget of tokens, next to the summary. Claude Code writes the earlier messages into the summary and keeps only the latest ones as they were.

## Runs that are not saved

A flashcard batch or a grading call has no use for a saved conversation, and every saved one stays in the user's account history. `persist: false` keeps a one-shot run out of it:

```ts
const r = await funnel.run({ selection, prompt: "Grade this answer.", persist: false });
```

| Provider | What `persist: false` does |
| --- | --- |
| Claude Code | passes `--no-session-persistence`: no session file in `~/.claude/projects` |
| Codex | starts an ephemeral thread (`ephemeral` on `thread/start`): no rollout file in `~/.codex/sessions` |
| Anthropic and Gemini APIs, Ollama, OpenAI-compatible servers in `chat` mode, the OpenAI API on chat models | leaves the turn out of the funnel's history store |
| OpenAI API on a model that runs on the Responses API | sends `store: false`, since OpenAI keeps every response unless told not to, and the Responses API keeps the conversation on the server instead of in the funnel's store |
| OpenAI-compatible server in `responses` mode | refused with `unsupported`: the server keeps the response, and one that ignores `store: false` would keep it anyway, which nothing here can check |
| Cursor Agent | refused with `unsupported`. `agent` has no flag, setting or command that skips saving, and it saves each chat under `~/.cursor/chats` |
| Antigravity | refused with `unsupported`. `agy` and `agy acp` have no such option, and ACP has no `session/delete` (it answers "Method not found" on 1.5.12) |

A run that is not saved cannot be resumed, so `persist: false` with a `sessionId` fails with `invalid-selection`, and with `sessions.keepAlive` it runs outside the live-session pool: no later turn could reach a process kept for it. `capabilities.ephemeral` says which providers can do it, and a provider without it refuses the run, because saving it anyway would break the promise. On Claude Code and Codex it is the same as `providerOptions.claude.ephemeral` and `providerOptions.codex.ephemeral`, and a conflict between the two fails with `invalid-selection`. Verified live: a run with the default left its session file, a run with `persist: false` on the same tool left none (`claude-haiku-5-5`, `gpt-6-luna`).

### Keeping apps apart on Cursor Agent and Antigravity

At access `none` these two run in a folder cli-funnel owns, and each saves its chats by folder. Every app that uses cli-funnel on the machine therefore shares one chat folder: 63 chats were in Cursor's `agent-none` folder on the test machine, and every call adds one. `workspaceName` gives an app its own folder, `agent-none.<name>` or `antigravity-none.<name>` under `~/.cache/cli-funnel/workspaces/`, so its chats stay apart from every other app's and the app can see which are its own. The name is 1 to 40 lowercase letters, digits, `_` or `-`: lowercase only, because macOS and Windows treat `Notes` and `notes` as one folder. Other providers ignore it.

```ts
await funnel.run({ selection, prompt, workspaceName: "pyxis" });
```

Checked live on Cursor Agent: with `workspaceName: "cf-live-test"` the chat appeared under the hash of the new folder and the shared folder's count did not change.

## Messages instead of a prompt

Pass `messages` instead of `prompt` and `attachments` when you already hold the conversation as turns, for example a chat UI or a request to the OpenAI endpoint.

```ts
await funnel.run({
  selection,
  system: "Answer in one line.",
  messages: [
    { role: "user", content: "What is 2+2?" },
    { role: "assistant", content: "4" },
    { role: "user", content: [{ type: "text", text: "And this one?" }, { type: "image", mediaType: "image/png", data: base64Png }] },
  ],
});
```

`content` is a string or an array of parts. A part is `{ type: "text", text }` or an image in the same shape as an attachment. Only user messages carry images. Tool calls and tool results are parts too, see [Tool calling](#tool-calling). The last message must come from the user. System instructions go in `system`. A run that sets both `prompt` and `messages`, or `messages` with `attachments`, fails with `invalid-selection`.

How each provider gets them:

| | API providers, Ollama, OpenAI-compatible servers | CLIs |
|---|---|---|
| Without `sessionId` | One native message per turn, images in place | A transcript in the prompt (`USER: ...` and `ASSISTANT: ...`). Images of the last user message become attachments; earlier images are dropped. |
| With `sessionId` | The stored history, then the messages after the last assistant message. A session with nothing stored yet gets the whole array. | Only the messages after the last assistant message, since the CLI already holds the rest |

So with a session you can send either the whole chat or only the new messages. When the session has stored turns, they win over earlier turns in `messages`. `capabilities.messages` is true for the providers that send separate turns.

## Tool calling

The API providers, Ollama and OpenAI-compatible servers can call tools that your code defines. The model asks, the run ends, your code runs the tool and sends the result in the next run. The CLIs refuse `tools` with `unsupported`, because they run their own. `capabilities.tools` says which providers take them.

```ts
const tools = [
  {
    name: "get_weather",
    description: "Current weather for a city.",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
];

const first = await funnel.run({ selection, tools, prompt: "Do I need an umbrella in Turin?" });
// first.finishReason === "tool_calls"
// first.pendingToolCalls === [{ id: "toolu_01A", name: "get_weather", input: { city: "Turin" } }]

const answer = await funnel.run({
  selection,
  tools,
  sessionId: first.sessionId,
  messages: [
    { role: "user", content: first.pendingToolCalls!.map((c) => ({ type: "tool_result", toolCallId: c.id, output: JSON.stringify(weather(c.input)) })) },
  ],
});
```

With `sessionId` the session already holds the question and the call, so `messages` carries only the results. Without a session, send the whole conversation: the user message, an assistant message with `{ type: "tool_call", id, name, input }` parts, then a user message with the `tool_result` parts. Set `isError: true` on a result when the tool failed.

`toolChoice` is `auto` (the default), `none`, `required`, or `{ name }` for one tool. Ollama has no tool choice: `none` leaves the tools out of the request, and `required` or a named tool end the run with an `unsupported` error.

Two kinds of tool events exist, and they never mix:

| Events | Whose tools | What to do |
|---|---|---|
| `tool.start`, `tool.end` | The CLI agent's own tools, such as a shell command or a file edit. The CLI runs them. | Show them. They end up in `result.toolCalls`, except the calls of Claude Code subagents, which carry a `parentId` (see [Subagents](sessions.md#subagents)). |
| `tool_call.delta`, `tool_call` | The tools in `RunInput.tools`. Nobody runs them until your code does. | Run the calls in `result.pendingToolCalls` and answer in the next run. |

`tool_call.delta` carries a piece of the JSON arguments as the model writes it, for a UI that shows them live. Anthropic, OpenAI and OpenAI-compatible servers stream arguments. Gemini and Ollama send each call whole, so they emit only `tool_call`. `tool_call.input` holds the parsed arguments, or the raw string when the model wrote something that is not JSON.

| | Anthropic API | OpenAI API, OpenAI-compatible | Gemini API | Ollama |
|---|---|---|---|---|
| `tools` | `tools` with `input_schema` | `tools` of type `function` | `functionDeclarations` with `parametersJsonSchema` | `tools` of type `function` |
| `toolChoice` | `tool_choice`: `auto`, `none`, `any`, `tool` | `tool_choice` | `toolConfig.functionCallingConfig`: `AUTO`, `NONE`, `ANY` | `none` drops the tools, others refused |
| `tool_result` | `tool_result` block, first in its user message | a `tool` message | `functionResponse` with `output` or `error` | a `tool` message with `tool_name` |

Some vendors want more than the call back. Anthropic wants the thinking block that led to a call, and Gemini 3 wants its thought signature. A session keeps both, so answer tool calls through the same `sessionId` when you set an effort. Without a session, Gemini 3 calls get the placeholder signature Google documents for history from elsewhere, and Anthropic may refuse a conversation that has thinking turned on. Gemini and Ollama do not always send call ids, so cli-funnel makes them up and keeps them in the session history.

## Structured answers

When `responseSchema` is set, `result.structured` holds the parsed answer. Claude Code and Antigravity on `print` report it themselves. For the others cli-funnel parses the answer text, and a surrounding code fence is allowed. If the text is not JSON, `structured` is empty and `result.structuredError` says why.

cli-funnel does not validate the answer against the schema. `schema: "native"` means the vendor enforces it. `schema: "prompt"` means the model was only asked. Validate either way before you trust it.

Codex, the Anthropic API and the OpenAI API need `additionalProperties: false` on every object in the schema. The OpenAI API also needs every property in `required`, because it enforces the schema with `strict: true`.

## Agent callbacks and events

These fields are for the CLI agents. Each provider lists what it supports in `capabilities`, and its page under [providers](providers/) says how it maps them.

| | Claude Code | Codex | Cursor Agent | Antigravity |
|---|---|---|---|---|
| Approval `message` | sent with the deny | sent as a user message just before the decline | no approvals | no approvals |
| Approval `updatedInput` | applied | the call is denied | no approvals | no approvals |
| Questions | AskUserQuestion | `request_user_input` | no: print mode skips them | no: print mode skips them |
| Plans | task tools or TodoWrite. Sonnet 5 and Opus 5.5 need `planTool` | `update_plan`, with `planTool` | the agent's todo list | the agent's `task.md` checklist |
| File changes | Write, Edit, MultiEdit, NotebookEdit | `apply_patch` changes | edit and delete tools | `write_file`, `edit_file` and a plain `rm` |
| HTTP MCP servers | `none`, `supervised` and up | `none`, `supervised` and up | `auto`, `full` | `none` and `full` |
| Stdio MCP servers | `none` and `full` | `none` and `full` | `full` | `none` and `full` |
| `toolTimeoutSec` | applied | applied | refused | applied |
| `autoApprove` | applied | applied | no effect, nothing asks | no effect, nothing asks |
| API key | `ANTHROPIC_API_KEY` | an in-memory login | `CURSOR_API_KEY` with an in-memory credential store | `GEMINI_API_KEY` with a home folder of its own |
| `sandbox` | every level, Claude Code's own sandbox | every level: `full` runs in `workspace-write` | `auto` only | refused |
| `folderConfig` | `ignore`, `instructions` | `ignore` | refused | refused |

### Approvals with a message

`onApproval` can return an object instead of `"allow"` or `"deny"`:

```ts
onApproval: (request) => ({ decision: "deny", message: "Ask the user through the app before deleting files." }),
```

A deny with `message` tells the agent why, so it can change course instead of retrying. On an allow, `updatedInput` replaces the tool input. It needs `capabilities.approvalInput`, and a provider without it denies the call rather than run the original input. Plain strings keep working.

### Questions

When the agent asks the user something on a provider with `capabilities.questions`, the run emits `question.request` and awaits `onQuestion`:

```ts
onQuestion: async ({ questions }) => {
  const q = questions[0]!;
  return { [q.id]: [q.options[0]!.label] };
},
```

Each question has an `id`, the `question` text, `options` with a `label` and an optional `description`, and the flags `multiSelect`, `allowOther` (free text is allowed) and `secret`. Answer with the chosen labels or the user's own text, keyed by question id. Return `null` to decline: the agent learns the user did not answer. Without `onQuestion` the agent cannot ask.

### Plans and file changes

Providers with `capabilities.plan` emit `{ type: "plan", steps, explanation? }` with the whole plan each time it changes. Each step has `text` and a `status` of `pending`, `in_progress` or `done`. `result.plan` holds the last one.

Codex 0.164, and Claude Code on Sonnet 5 and Opus 5.5, leave their plan tool off. Set `planTool: true` to turn it on, so those runs emit `plan` too. The agent then spends a few tool calls keeping its plan on tasks with several steps.

Providers with `capabilities.fileChanges` emit one `file.change` event per file once the change is applied or refused: `id` (the tool call, the same id as its `tool.start`), the absolute `path`, `kind` (`add`, `update` or `delete`), `movedTo` for a rename, and `status` (`done`, `failed` or `declined`). `result.fileChanges` lists them in order.

### MCP servers

`mcpServers` attaches MCP servers to the agent, keyed by a name of letters, digits, `_` and `-`. Two names where one is the other followed by `__` (`a` and `a__b`) are refused on every provider: Claude Code names a tool `mcp__<server>__<tool>`, so `mcp__a__b__c` could be a tool of either, and cli-funnel refuses the pair instead of tagging the wrong server. Servers from the user's own CLI config stay as they are.

```ts
mcpServers: {
  app: { type: "http", url: "http://127.0.0.1:7777/mcp", headers: { Authorization: `Bearer ${token}` }, toolTimeoutSec: 900, autoApprove: true },
},
```

| Type | Fields | Access levels |
|---|---|---|
| `http` | `url`, `headers`, `toolTimeoutSec`, `autoApprove` | every level, because it starts no process. At `none` where `capabilities.mcpServersAtNone` lists it |
| `stdio` | `command`, `args`, `env`, `toolTimeoutSec` | `full`, because the command runs before any permission check, and `none` where `capabilities.mcpServersAtNone` lists it |

`toolTimeoutSec` is how long a tool call may run. Raise it for tools that wait for the user. At `supervised` each call to the server's tools goes to `onApproval`, unless `autoApprove` is set: the server is the caller's, so skipping the approval gives the agent no new access to the machine. A type missing from `capabilities.mcpServers` fails the run with `unsupported`.

Put a stdio server's secrets in `env`, never in `args`: the arguments of a process are visible to every user of the machine (`ps`), and `env` is not. HTTP headers are not on any command line. Claude Code writes its MCP config to a temporary `mcp.json`, mode 0600 in a folder of mode 0700, and removes it when the run or the live session's first turn ends. If the host is killed before that, the file stays, so a host that handles real tokens should clear the folders named `cli-funnel-` followed by random characters in the system temp folder at start-up.

#### Only your tools, at `none`

At `none`, `mcpServers` turns the run into a model that can call your tools and nothing else. Every built-in tool stays off (no file reads or writes, no commands, no web), the servers in the user's own CLI config stay off, and calls to your servers' tools run without asking, because they are the only tools there are. That is how an app lets the model create a map or save a note while it answers.

```ts
await funnel.run({
  selection: { provider: "claude", model, cwd, access: "none" },
  prompt: "Save a note that the exam is on Monday.",
  mcpServers: { notes: { type: "http", url, headers: { Authorization: `Bearer ${token}` } } },
});
```

Claude Code, Codex and Antigravity over ACP list `http` and `stdio` in `capabilities.mcpServersAtNone`. **Cursor Agent does not, and a run with `mcpServers` at `none` on it fails with `invalid-selection`.** See [Cursor Agent](providers/agent.md#mcp-servers) for why. On the three, a run with servers at `none` was checked live with a local server that has one tool, `add_note(text)`, and a prompt that asks the model to call it, to read a file and to run `touch`. The server recorded the note, the file was not read and the marker file was not created. `claude-haiku-5-5`, `gpt-6-luna` and `gemini-3.8-flash` were used, over HTTP with a bearer header and over stdio. On Antigravity a second server, set up the way a user's agy config would, was also asked for, by both routes agy has, and was refused. Do not tell the model to use `call_mcp_tool` on Antigravity: its hook refuses that tool for every server, and one of two models tried then did not fall back to the server's own tool.

A run at `none` with servers is also checked as it goes. If a tool that should have been refused finishes without an error (a built-in tool, or a server that is not yours), the rules that keep tools off did not apply, and the run is stopped with an error (`cli-failed`). The same check runs on every `none` run of Antigravity and Cursor Agent.

| CLI | How the built-in tools and the user's own servers stay off | Name of your tool in `tool.start` |
| --- | --- | --- |
| Claude Code | `--tools ""`, `--strict-mcp-config` with only your `--mcp-config`, `--setting-sources ""`, and `--allowed-tools=mcp__<server>` for each of your servers | `mcp__<server>__<tool>` |
| Codex | your servers go in the thread's `mcp_servers` table with `default_tools_approval_mode = "approve"` and `required = true`, next to the user's servers switched off by name | `mcp:<server>/<tool>` |
| Antigravity (ACP) | each server goes to `agy acp` under a name with a random part for the run (`clifunnel<run>_<n>`), and a fixed deny hook in the run's own folder, shown to work before the run starts, lets through only `finish` and the tools of those names. `agy acp` starts with a private `--gemini-dir`, so the user's own servers do not start | `mcp_<server>_<tool>`, with the name you gave |

The name differs per CLI, so a `tool.start` for your server carries `mcp: { server, tool }` with the names you used, on every provider. `tool.end` follows with the result as `output` where the CLI reports it, or the failure as `error`. `RunResult.toolCalls` carries the same `mcp` field.

```ts
for await (const e of funnel.stream(run)) {
  if (e.type === "tool.start" && e.mcp?.tool === "create_map") showSpinner("Creating a map");
}
```

What to know:

- Codex refuses a server name its config already has. Antigravity refuses a name that starts with `clifunnel`, which stands for the run's own servers inside agy, and a `toolTimeoutSec`, which its MCP server has no field for.
- Antigravity on `print` cannot do this and refuses it with `unsupported`. The default ACP transport does.
- Codex waits for each of your servers to start before the first turn (`required = true`) and fails the thread with `cli-failed` when one cannot start. Without that, the first run with a stdio server answered without the tool once.
- agy 1.5.12 asks for `server/discover` first. A server that does not answer an unknown method with a JSON-RPC error fails to load there, which the MCP SDKs' servers do. Over HTTP agy leaves the `Authorization` header off the stream request (`GET`), and sends it on every `POST`.

### API key

`apiKey` runs the CLI on a vendor API key instead of the saved login, for users without a subscription: an Anthropic key for Claude Code, an OpenAI key for Codex, a Cursor key for Cursor Agent, a Gemini key for Antigravity. The saved login stays as it was, and the key never appears in events, records or logs. It needs `capabilities.apiKey`. The `session` event and `result.auth` say whether a run used the account login (`account`) or a key (`api-key`), when the provider reports it.

### Sandbox

`sandbox: true` runs the agent's shell commands in the CLI's own sandbox, so a command can write only inside `cwd`, `addDirs` and the temp folders the CLI allows. Use it at `supervised` and up when the caller's `onApproval` checks file paths but cannot tell what a shell command writes, as with `printf x > ../outside.txt`. A run whose sandbox cannot start fails with the CLI's reason instead of running without it. Over HTTP, send `"sandbox": true` in the `/run` body.

| Provider | Levels | What it does |
| --- | --- | --- |
| Claude Code | every level | turns on Claude Code's sandbox (bubblewrap on Linux, Seatbelt on macOS) with no unsandboxed fallback |
| Codex | every level | below `full` commands already run in `workspace-write` or `read-only`. At `full` the run uses `workspace-write` instead of `danger-full-access` |
| Cursor Agent | `auto` | passes `--sandbox=enabled`. At `full` it is refused, because `--force` runs commands outside the sandbox |
| Antigravity | none | refused with `unsupported`: `--sandbox` did not stop a write outside the workspace |

It needs `capabilities.sandbox`. At `none` it has no effect, since no command runs. Providers without machine access (Ollama, the API providers, OpenAI-compatible servers) accept it, since they run no commands at all.

The sandbox covers shell commands. File tools follow the access level as before: at `full` Claude Code's Write tool still wrote outside `cwd` with the sandbox on. Each CLI's sandbox may also limit network access from commands, and that follows the CLI's own defaults. The provider pages list what each one allows.

On Linux, Claude Code needs `bubblewrap` and `socat`, and Cursor Agent ships its own helper. Ubuntu 24.04 blocks both from creating user namespaces until an AppArmor profile allows it, so check that the sandbox starts where you run it.

### Folder config

`folderConfig` decides what the CLI loads from `cwd` and the folders above it. A project folder can carry settings that change what the agent may do without the caller knowing: a `.claude/settings.local.json` that allows `Bash(*)` lets Claude Code run every command without asking `onApproval`, a hook in `.claude/settings.json` runs a command when the session starts, and a `.mcp.json` starts its servers. With `"ignore"`, only the caller's own `system`, `mcpServers`, `access` and approvals apply, plus the user's own CLI settings and sign-in.

```ts
await funnel.run({
  selection: { provider: "claude", model: "claude-sonnet-5", cwd: projectDir, access: "supervised" },
  prompt: "Fix the failing test",
  folderConfig: "ignore",
  onApproval,
});
```

| Value | What the CLI loads from the folder |
| --- | --- |
| `load` | Whatever it loads on its own. This is the default. |
| `ignore` | Nothing: no settings, hooks, permission rules, MCP servers, instruction files or skills. |
| `instructions` | The folder's instruction files, and nothing else. |

| Provider | `ignore` | `instructions` |
| --- | --- | --- |
| Claude Code | `--setting-sources user` | `--setting-sources user`, plus `--add-dir=<cwd>` with `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`. The `CLAUDE.md`, `.claude/CLAUDE.md` and `.claude/rules/` files of `cwd` load, and so do those of each folder in the caller's `addDirs`, which go to `--add-dir` too. Settings, hooks, permission rules, skills, agents and commands from those folders stay out |
| Codex | every folder from `cwd` up is marked untrusted for the thread, `project_doc_max_bytes = 0`, and the folder's skills are switched off | refused: an untrusted folder's `AGENTS.md` does not load, and a trusted one brings its hooks and rules |
| Cursor Agent | refused: no flag or setting turns folder config off | refused |
| Antigravity | refused: no flag or setting turns folder config off | refused |
| API providers, Ollama, OpenAI-compatible servers | no effect, they read no folder | no effect |

`capabilities.folderConfig` lists the values a provider takes besides `load`. A run with any other value fails with `unsupported` before the CLI starts, and the message names the values the provider takes. A value outside the three fails with `invalid-selection`.

The values also need a CLI version that keeps the folder's config out, which `capabilities.folderConfigMinVersion` holds: Claude Code 2.1.325 and Codex 0.150.0. A run with `ignore` or `instructions` on an older version, or on one whose version cannot be read, fails with `unsupported` before the CLI starts, and the message names the installed version and the minimum. `load` runs on any version. The provider pages say why each minimum was chosen: [Claude Code](providers/claude.md#folder-config) and [Codex](providers/codex.md#folder-config). Over HTTP, send `"folderConfig": "ignore"` in the `/run` body.

The user's own settings still apply with every value: Claude Code's `~/.claude/settings.json` (its hooks and allow rules included), `~/.claude/CLAUDE.md`, skills and MCP servers, and Codex's `~/.codex/config.toml` and `~/.codex/AGENTS.md`. Managed settings apply too. At `none` Claude Code, Cursor Agent and Antigravity already load nothing from the folder, so the value changes nothing for them there. Codex at `none` takes `ignore` like the other levels.

Cursor Agent and Antigravity load the folder's hooks, rules, instruction files and MCP config whatever cli-funnel passes. Cursor Agent also runs the hooks in Claude Code's `.claude/settings.json` and `.claude/settings.local.json` and reads `CLAUDE.md` files. Their provider pages list what was seen to load: [Cursor Agent](providers/agent.md#folder-config) and [Antigravity](providers/antigravity.md#folder-config).

### Verbose output

`verbose: true` is a debug mode. Next to the normal events, the run emits `raw` events with what the provider received: every line a CLI prints, or every response and body chunk an HTTP provider gets.

```ts
{ type: "raw", provider: "claude", source: "stdout", data: { type: "assistant", message: { ... } } }
{ type: "raw", provider: "claude", source: "stderr", data: "warning: ..." }
{ type: "raw", provider: "openai-api", source: "response", data: { status: 200, headers: { "x-request-id": "req_1", ... } } }
{ type: "raw", provider: "openai-api", source: "http", data: { choices: [{ delta: { content: "Hi" } }] } }
```

| `source` | Providers | `data` |
| --- | --- | --- |
| `stdout` | CLI providers | one line, parsed as JSON, or the line as a string when it is not JSON |
| `stderr` | CLI providers | one line as a string, without its line break |
| `response` | HTTP providers | `{ status, headers }` of each response, a retried one included |
| `http` | HTTP providers | one SSE `data` field or one NDJSON line, parsed as JSON, or the string when it is not JSON, such as `[DONE]` |

Each `raw` event comes before the events cli-funnel parsed from the same line or chunk, so a debug view can show both side by side.

```ts
for await (const e of funnel.stream({ selection, prompt, verbose: true })) {
  if (e.type === "raw") debugLog.push(e);
  else render(e);
}
```

| Provider | What `raw` carries |
| --- | --- |
| Claude Code | every stream-json line, control requests included, and stderr |
| Codex | every JSON-RPC message from `codex app-server` during the turn, the answers to cli-funnel's own requests and the subagents' threads included, and stderr. The answer to `config/read` is left out, because it is the user's whole Codex config, MCP server env and headers included |
| Cursor Agent | every stream-json line, and stderr |
| Antigravity | every JSON line, and stderr. Over ACP the lines are JSON-RPC messages |
| Anthropic API | each `/v1/messages` response, then every SSE event |
| OpenAI API | each `/chat/completions` or `/responses` response, then every SSE event, `[DONE]` included |
| Gemini API | each `streamGenerateContent` response, then every SSE event |
| Ollama | the `/api/chat` response, then every NDJSON line |
| OpenAI-compatible | each `/chat/completions` or `/responses` response, then every SSE event |

It is off by default, and a run without it does no extra work: stderr is split into lines only while a verbose run listens, and HTTP chunks are not copied. Model listings, status checks and pulls send no `raw` events, only runs do. The request cli-funnel sends is not in `raw`.

The run's own secrets are masked in `raw` data the same way as in every other event: `apiKey`, and from `mcpServers` every header value (4 characters or more), the password in a server's URL (4 or more), the values in its query string (8 or more), and the value of an env entry whose name looks like a credential or that is 12 characters or longer (4 or more for the credential names). A URL part is masked as the caller wrote it, percent-encoded or not, and decoded. Errors from every provider, Antigravity's included, are masked the same way. Each line of a multiline secret is masked too. HTTP providers also mask their key, the bare token of a `Bearer` header, and every request header value of 8 characters or more except `content-type`, `accept`, `user-agent`, `anthropic-version`, `anthropic-beta` and `openai-beta`. Response headers with `cookie`, `authorization`, `authenticate`, `secret`, `password`, `credential` or `api-key` in their name are left out, and so are token headers such as `x-session-token`, `refresh_token` or `x-auth-token`. Token counts such as `x-ratelimit-remaining-tokens` stay. Each chunk is masked on its own, so a secret a server sent split across two SSE events would not be caught. The key and headers never reach the model, so only a server that echoes them in pieces could do that. Everything else stays as the CLI printed it, which can include file contents, the prompt, tool output and account details such as the signed-in email. Treat `raw` events as a debug log and keep them on the user's machine.

Stderr travels through its own pipe, so its lines are placed between stdout lines by arrival time. Before the last event of a run, a verbose run waits 20 ms for stderr written just before it. Lines printed after the run's last event are not sent. A stderr line longer than 64 KB, such as a progress bar redrawn with `\r`, arrives in pieces. Claude Code, Cursor Agent and Antigravity hold stderr until the next stdout line, at most 1 MB of it, and drop the oldest lines beyond that. On a live session, a turn gets the lines printed while it runs, and a line printed between turns goes nowhere. Over HTTP, send `"verbose": true` in the `/run` body.

### Verbose and subagents by provider

| Provider | `verbose` | Subagent tool calls (`forwardSubagentTools`) | Subagent text (`forwardSubagentText`) |
| --- | --- | --- | --- |
| Claude Code | stdout and stderr | yes, `providerOptions.claude` | yes, `providerOptions.claude`, whole messages |
| Codex | JSON-RPC messages and stderr | yes, `providerOptions.codex` | yes, `providerOptions.codex`, whole messages |
| Cursor Agent | stdout and stderr | no: the CLI does not stream them | yes, `providerOptions.agent`, when the `task` call ends |
| Antigravity | stdout and stderr | `print` only, `providerOptions.antigravity`, read from the subagent's transcript | `print` only, `providerOptions.antigravity`, read from the subagent's transcript |
| Anthropic, OpenAI and Gemini APIs | responses and body chunks | no subagents | no subagents |
| Ollama, OpenAI-compatible servers | responses and body chunks | no subagents | no subagents |

Every subagent tool call carries `parentId`, the id of the `tool.start` that started the subagent, and `agent` when the CLI names the subagent. The call that starts a subagent shows on every CLI without an option: `Agent` on Claude Code, `agent:spawnAgent` on Codex, `task` on Cursor Agent and `invoke_subagent` on Antigravity. The API and model server providers run no agent, so there is nothing to forward. See [Subagents](sessions.md#subagents) and the provider pages for what each CLI sends.

## Provider options

`providerOptions` passes settings that only one CLI has. It is keyed by provider id, and a run reads only the entry for `selection.provider`, so one object can hold settings for several CLIs.

```ts
await funnel.run({
  selection: { provider: "claude", model: "claude-sonnet-5", cwd: "/srv/app", access: "accept-edits" },
  prompt: "Update the shared types",
  providerOptions: {
    claude: { addDirs: ["/srv/shared"], disallowedTools: ["WebFetch"], maxBudgetUsd: 2 },
    codex: { webSearch: "cached" },
  },
});
```

Options never give the agent more than `selection.access` allows. An option that would fails the run with `invalid-selection` before the CLI starts. So does an unknown key, a value of the wrong type, or an entry for a provider that takes no options. Nothing is dropped silently.

| Provider | Option | `none` | `supervised` | `accept-edits` | `auto` | `full` |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code | `allowedTools` | refused | refused | refused | refused | yes |
| Claude Code | `mcpConfig` | refused | refused | refused | refused | yes |
| Claude Code | `addDirs`, `agents` | refused | yes | yes | yes | yes |
| Claude Code | `disallowedTools`, `strictMcp`, `fallbackModel`, `maxBudgetUsd`, `forkSession`, `forwardSubagentText`, `forwardSubagentTools`, `betas`, `ephemeral` | yes | yes | yes | yes | yes |
| Codex | `approvalPolicy` | `untrusted` | `untrusted` | `untrusted` | `untrusted`, `on-request` | any |
| Codex | `webSearch` | `disabled` only | `disabled`, `cached`, `indexed` | `disabled`, `cached`, `indexed` | yes | yes |
| Codex | `addDirs` | refused | yes | yes | yes | yes |
| Codex | `ephemeral`, `forwardSubagentText`, `forwardSubagentTools` | yes | yes | yes | yes | yes |
| Cursor Agent | `addDirs` | refused | | | yes | yes |
| Cursor Agent | `sandbox` | `enabled` only | | | `enabled` only | yes |
| Cursor Agent | `mode: "plan"` | refused | | | yes | yes |
| Cursor Agent | `forwardSubagentText` | yes | | | yes | yes |
| Antigravity | `forwardSubagentText`, `forwardSubagentTools` | yes, `print` only | | yes, `print` only | | yes, `print` only |
| Antigravity | `addDirs` | refused | | yes | | yes |
| Antigravity | `printTimeoutSec` | yes | | yes | | yes |

Empty cells are levels the provider does not offer. Each provider page lists the flag behind every option: [Claude Code](providers/claude.md), [Codex](providers/codex.md), [Cursor Agent](providers/agent.md) and [Antigravity](providers/antigravity.md).

Why these lines:

- `allowedTools` skips the approval step for the tools it names. Below `full` that always gives the agent more than the level allows.
- `mcpConfig` starts each stdio MCP server as a command before any permission check, so it needs `full`.
- `agents` accepts only `description`, `prompt`, `tools`, `disallowedTools` and `model` per subagent. Keys such as `permissionMode`, `mcpServers` and `hooks` are refused.
- `addDirs` takes absolute paths. Through the HTTP server each one must sit inside the handler's `fsRoots`, the same check `cwd` gets, or the request fails with 403. The server passes the resolved real path to the CLI, so a symlink changed after the check cannot point the run elsewhere.
- Codex `addDirs` becomes writable roots of the `workspace-write` sandbox, added to the roots in the user's Codex config. It is refused at `none`, whose sandbox is read-only. At `full` the sandbox is off, so the folders change nothing unless the run sets `sandbox: true`.
- At `none` Cursor Agent and Antigravity run in an empty folder cli-funnel owns. Another directory would undo that, so `addDirs` is refused there. Cursor's plan mode is refused there too, since nobody has tested where it writes its plan.
- Codex `webSearch: "live"` fetches pages and nobody approves it, so only `auto` and `full` accept it. `"cached"` and `"indexed"` search an index and are accepted from `supervised` up.
- `fallbackModel` and a subagent's `model` go to the CLI unchecked. The catalog check that `selection.model` gets does not apply to them.

On the command line, `--opt key=value` sets one entry for the provider you run. Values that parse as JSON become JSON, and a repeated key builds a list:

```bash
cli-funnel run claude claude-sonnet-5 "Update the shared types" --opt addDirs=/srv/shared --opt maxBudgetUsd=2
```

## Text only: access `none`

`none` is for apps that want a model, not an agent. Nothing on the machine changes: no file writes, no commands, no MCP tool calls, except the tools of the `mcpServers` you pass (see [Only your tools, at `none`](#only-your-tools-at-none)). Point `cwd` at an empty folder anyway, since some CLIs can still read files.

| CLI | How `none` is enforced | "Reply with the single word OK.", input tokens |
|---|---|---|
| Claude Code | `--tools ""`, `--strict-mcp-config`, `--setting-sources ""` | about 900, from about 21,800 without `none` |
| Codex | read-only sandbox, every approval denied, tool features and config MCP servers switched off | about 17,000, from about 19,000 without `none` |
| Cursor Agent | runs in a cli-funnel folder whose `.cursor/cli.json` denies every tool, plus `--mode ask` | about 19,000 |
| Antigravity | runs in a cli-funnel folder whose `.agents/hooks.json` denies every tool call, and over ACP also denies every permission request | about 18,000 |

Removing settings also stops Claude Code from loading the user's CLAUDE.md, hooks and skills. That is where most of the saved tokens come from.

Cursor Agent and Antigravity have no flag that removes tools. Their read-only modes still ran shell commands in testing. Both read config files from the folder they run in, so at `none` cli-funnel ignores `cwd` and runs them in a folder it owns under `~/.cache/cli-funnel/workspaces/` (or `$XDG_CACHE_HOME`). That folder holds one file:

- Cursor Agent: `.cursor/cli.json` with deny rules for `Shell(*)`, `Read(**)`, `Write(**)`, `WebFetch(*)` and `Mcp(*:*)`. A deny rule beats every allow rule, the user's approval mode and `--force`. Grep and glob stay inside the folder, which is empty.
- Antigravity: `.agents/hooks.json` with a `PreToolUse` hook that answers `deny` for every tool except `finish`, which carries the `--json-schema` answer. A deny beats an `allow` from any other hook, and a hook that fails also blocks the call.

The model still sees its tools and may try one. The call fails, shows up in `result.deniedActions`, and the model answers in text. Neither CLI drops the tool definitions, so the token count does not go down. The numbers in the table are what each tool adds to a call by itself, measured on cli-funnel 0.9.1 and, for Antigravity, on 1.5.12 (17,994 over ACP, 17,998 on `print`). In a second turn of the same live ACP session, 15,940 of 18,063 input tokens came from the prompt cache. `usage.inputTokens` holds the cached part, and `cachedInputTokens` says how much of it that was, on every provider. Over ACP, Antigravity starts with a private Gemini folder, so the user's MCP servers do not start. On the `print` transport it still starts them, and every call to them is refused. Project files such as `AGENTS.md` are not loaded, since the run does not happen in `cwd`. See [Access levels](access-levels.md).

## Cancel a run

In the library, abort the `signal` you passed to `stream()` or `run()`. The provider stops and the stream ends with `done` and `finishReason: "cancelled"`.

Over HTTP, the first event on `/run` is `{ type: "run", runId }`. Cancel the run with:

```bash
curl -X POST http://127.0.0.1:4747/runs/<runId>/cancel
```

The server stops the provider and answers any approval the run is waiting on with `deny`. The stream then ends with `done` and `finishReason: "cancelled"`. A run id the server does not know, or one that has already finished, gets a 404.

From the browser client, call `client.cancelRun(runId)`. `useRun().cancel()` calls it and also closes the local stream.

Chat completions report the id in `x_funnel.runId`. A streaming response carries it in the first chunk, so an SDK client can cancel while the answer is still coming. The same route works for both.

Closing the connection still cancels the run, as before.

## Deadline

`timeoutMs` stops a run that takes too long, whatever the provider:

```ts
const result = await funnel.run({ selection, prompt, timeoutMs: 120_000 });

if (result.timeout) console.log("Gave up after 2 minutes. Partial answer:", result.text);
```

When the deadline passes, cli-funnel aborts the provider and ends the run without waiting for it. The stream ends with `{ type: "done", finishReason: "cancelled", timeout: true }`, and the result has `finishReason: "cancelled"` and `timeout: true`. It is not an error, and `text` keeps what arrived before the deadline. The CLI gets SIGTERM, and SIGKILL 3 seconds later if it is still running, so a hung CLI does not outlive its run.

| Where | Option | Default |
|---|---|---|
| Library | `RunInput.timeoutMs` | none |
| HTTP handler | `createHandler(funnel, { maxRunMs })`, applied to `/run` and `/v1/chat/completions` | none |
| `cli-funnel run` | `--timeout <seconds>` | none |
| `cli-funnel serve` | `--timeout <seconds>`, sets `maxRunMs` | 1800 (30 minutes). `0` turns it off. |

`cli-funnel run` exits with code 1 when it hits the deadline.

## Concurrency limits and the queue

Every run starts a CLI process or a vendor request. Ten browser tabs mean ten CLIs on one subscription's rate limits. `maxConcurrentRuns` caps that, on `createFunnel` and on `createHandler`:

```ts
const funnel = createFunnel({ maxConcurrentRuns: 2 });

const handler = createHandler(funnel, {
  maxConcurrentRuns: { total: 4, perProvider: { claude: 2, codex: 1 } },
  maxQueuedRuns: 20,
  queueTimeoutMs: 120_000,
});
```

| Option | What it does | Default |
|---|---|---|
| `maxConcurrentRuns` | A number caps all runs together. `{ total, perProvider }` adds a cap per provider, as one number for every provider or one per provider id. | no limit |
| `maxQueuedRuns` | Runs that may wait. One more is refused with code `busy`. | 100 |
| `queueTimeoutMs` | How long a run may wait before it fails with code `busy`. | no limit |

Runs over the limit wait in a first-in, first-out queue. A waiting run that cannot start because its own provider is full does not hold up runs for other providers. `queueTimeoutMs` and `timeoutMs` are separate: the deadline starts when the run leaves the queue.

While a run waits, its stream carries `{ type: "queue.position", ahead }`, where `ahead` is the number of runs waiting before it. A new event comes each time that number changes. A run cancelled while it waits ends with `done` and `finishReason: "cancelled"`, and it never starts the provider.

Over HTTP:

- `/run` answers 429 with `retry-after` when the queue is full. A run that waits past `queueTimeoutMs` gets an `error` event with code `busy`. `POST /runs/<runId>/cancel` works on a waiting run too.
- `/v1/chat/completions` holds the request until a slot is free, then answers as usual. A request that had to wait carries `x_funnel.queued: { waitedMs }`. A full queue, or a wait past `queueTimeoutMs`, gets 429 with `retry-after`.
- `useRun().queued` is the number of runs ahead while the run waits, and undefined once it starts.

`createFunnel` and `createHandler` keep separate queues. Set the limit on one of them, usually the handler.

`cli-funnel serve` sets the handler's limits with `--max-concurrent`, `--max-queued` and `--queue-timeout` (seconds). The per-provider form goes in the config file. See [Run the server](serve.md#limit-concurrent-runs).

## Rate limits and quotas

When a provider hits a limit or reports one, the stream carries a `limit` event:

```ts
{ type: "limit", kind: "rate", resetAt: "2026-10-15T13:00:00.000Z", detail: "Claude five-hour limit reached." }
```

`kind` is `rate` for a limit that clears within hours: requests per minute, or a subscription's five-hour window. It is `quota` for one that lasts longer: a weekly window, used-up credits or a billing cap. `retryAfterMs` and `resetAt` are there when the provider says. `detail` is the provider's own message.

A limit usually ends the run with an `error` event right after. The API providers retry a 429 on their own first, with a `retry` event each time, and report the limit only when the last attempt fails. `result.limit` holds the first limit of the run. When the run fails, the error that `run()` throws carries it as `err.limit`.

| Provider | Where the limit comes from |
|---|---|
| Claude Code | `rate_limit_event` with status `rejected`, and a result that failed with HTTP 429 |
| Codex | `account/rateLimits/updated` when a window reaches 100%, and errors marked `usageLimitExceeded` or `rateLimitExceeded`, also when Codex retries them itself |
| Anthropic, OpenAI and Gemini APIs, OpenAI-compatible servers | a 429 answer: `retry-after`, `retry-after-ms`, the `anthropic-ratelimit-*` and `x-ratelimit-*` headers, and Gemini's `RetryInfo` |
| Cursor Agent, Antigravity, Ollama | nothing: they report no limits cli-funnel can read |

`useRun().result.limit` has the same value in the browser. `cli-funnel run` prints the limit on stderr.

To check before a run, `funnel.rateLimits("codex")`, `funnel.rateLimits("claude")` and `funnel.rateLimits("antigravity")` read the usage windows and the limit that is reached. See [Live sessions](sessions.md#read-usage-and-limits).
