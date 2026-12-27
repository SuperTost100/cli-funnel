import { existsSync } from "node:fs";
import {
  ACCESS_LEVELS,
  FunnelError,
  type AuthStatus,
  type Capabilities,
  type FunnelEvent,
  type McpServer,
  type ModelInfo,
  type ProcessOptions,
  type Provider,
  type ProviderContext,
  type Question,
  type QuestionAnswers,
  type QuestionRequest,
  type RateLimits,
  type RunInput,
  type Usage,
} from "../../types.js";
import { askApproval, askQuestion, detectInstallation, exitedEarly, findBinary, rawTap, runLogout, runUpdate, spawnLogin, stderrTail } from "../base.js";
import { bool, dirList, flag, invalidOption, mcpServersFor, object, optionsFor, positive, requireAccess, str, stringList, unsaved } from "../options.js";
import { runSecrets } from "../../util/redact.js";
import { manifestModels, mergeModels } from "../../catalog/manifest.js";
import { needsArgFile, writeArgFile, type ArgFile } from "../../util/argfile.js";
import { exec, spawnStream, type Streamed } from "../../util/process.js";
import { openClaudeSession, type Steers } from "./live.js";
import { FEEDBACK_CHANNELS } from "../feedback.js";
import { requireMachine } from "../../selection.js";
import { editPath, newClaudeTrack, parseClaudeMessage, parseModels, unfinishedCompaction, parseUsage, PERMISSION_MODE, type ClaudeTrack, type ForwardSubagents } from "./parser.js";

const BIN = "claude";
const TESTED_RANGE = { min: "2.1.0" };

/**
 * The oldest Claude Code that keeps `folderConfig` as promised. Both values rest on `--setting-sources user`, and
 * releases up to 2.1.313 still let an excluded settings file supply auto mode rules and saved permission consents
 * (2.1.314), nested `.claude/rules` files load (2.1.211) and spawned sessions such as teammates start without the
 * restriction (2.1.281). Up to 2.1.324 a committed `.claude/settings.local.json` could also be treated as the user's
 * own when the CLI started in some subfolders of a repository (2.1.325), which is the file this option exists for. Older releases also leave out pieces `instructions` needs: `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD`
 * arrived in 2.1.20, and 2.1.281 stopped sending an `--add-dir` folder inside `cwd` to the model twice. The behaviour
 * was checked on 2.1.323, before that last fix. See docs/providers/claude.md#folder-config.
 */
const FOLDER_CONFIG_MIN = "2.1.325";

const capabilities: Capabilities = {
  access: ["none", "supervised", "accept-edits", "auto", "full"],
  effort: true,
  contextWindow: true,
  fast: false,
  resume: true,
  ephemeral: true,
  approvals: true,
  approvalInput: true,
  images: true,
  system: "native",
  schema: "native",
  mcpServers: ["http", "stdio"],
  mcpServersAtNone: ["http", "stdio"],
  apiKey: true,
  plan: true,
  fileChanges: true,
  questions: true,
  sandbox: true,
  context: true,
  compact: true,
  folderConfig: ["instructions", "ignore"],
  folderConfigMinVersion: FOLDER_CONFIG_MIN,
};

const MCP_KINDS: McpServer["type"][] = ["http", "stdio"];

/**
 * `none` removes every built-in tool, skips MCP servers and skips the user, project and local
 * settings files, so hooks, skills and CLAUDE.md do not load. Measured: a one-line prompt drops
 * from about 21,800 input tokens to about 400.
 */
const NO_TOOLS = ["--tools", "", "--strict-mcp-config", "--setting-sources", ""];

/**
 * `--settings` for `RunInput.sandbox`. Bash commands run in Claude Code's sandbox (bubblewrap on Linux, Seatbelt on
 * macOS), which lets them write only in the working directories and the CLI's temp folder. `failIfUnavailable` stops
 * the CLI at startup when the sandbox cannot start, where it would otherwise warn and run unconfined.
 * `allowUnsandboxedCommands: false` drops the model's `dangerouslyDisableSandbox` escape, and
 * `autoAllowBashIfSandboxed: false` keeps every command going through the access level's approvals.
 */
const SANDBOX_SETTINGS = { sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false } };

/**
 * `--setting-sources user` for `RunInput.folderConfig`. Project and local settings carry hooks, permission rules, env and
 * the `.mcp.json` servers of the folder and the folders above it, and the same source switch leaves out the project's
 * CLAUDE.md, rules, skills, agents and commands. The user's own settings, CLAUDE.md and MCP servers stay. Checked on
 * 2.1.323. `none` already passes `--setting-sources ""`, which drops the user's settings too.
 */
const USER_SETTINGS_ONLY = ["--setting-sources", "user"];

/**
 * With this variable Claude Code loads `CLAUDE.md`, `.claude/CLAUDE.md` and `.claude/rules/*.md` from each `--add-dir`
 * folder. `folderConfig: "instructions"` adds `cwd` that way, so its instruction files come back without its settings.
 */
const ADD_DIR_INSTRUCTIONS = { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" };

/** True when the run keeps the folder's settings out. `none` does that already, and more. */
const skipsFolder = (input: RunInput): boolean => input.selection.access !== "none" && (input.folderConfig === "ignore" || input.folderConfig === "instructions");

/** True when the folder's instruction files come back through `--add-dir` (see `ADD_DIR_INSTRUCTIONS`). */
const keepsInstructions = (input: RunInput): boolean => skipsFolder(input) && input.folderConfig === "instructions";

/** Claude Code picks the 1M context variant of a model through the `[1m]` suffix on the model id. */
function cliModel(selection: RunInput["selection"]): string {
  return selection.contextWindow === 1_000_000 && !selection.model.endsWith("[1m]") ? `${selection.model}[1m]` : selection.model;
}

/** True when tool prompts go to `onApproval`. `full` never prompts and `none` has no tools. */
function asksCaller(input: RunInput): boolean {
  const { access } = input.selection;
  return access !== "full" && access !== "none" && !!input.onApproval;
}

/** Names of the caller's HTTP MCP servers whose tool calls run without `onApproval`. */
function autoApproved(input: RunInput): Set<string> {
  return new Set(mcpServersFor(input, MCP_KINDS, undefined, MCP_KINDS).flatMap(([name, s]) => (s.type === "http" && s.autoApprove ? [name] : [])));
}

/**
 * `--permission-prompt-tool stdio` sends tool prompts to the provider as `can_use_tool` requests. Without it the CLI
 * denies anything that needs a prompt, and it leaves out the AskUserQuestion tool. So it is on for approvals, for
 * questions, and for auto-approved MCP servers. Prompts the caller would not have been asked about before are denied
 * by the provider, as the CLI did (see `answerControlRequest`).
 */
function usesPromptTool(input: RunInput): boolean {
  const { access } = input.selection;
  if (access === "none") return false;
  if (input.onQuestion) return true;
  return asksCaller(input) || (access !== "full" && autoApproved(input).size > 0);
}

/** One server of `mcpServers` in Claude Code's `--mcp-config` shape. `timeout` is the per-server tool call limit in ms. */
function claudeMcpServer(s: McpServer): Record<string, unknown> {
  const timeout = s.toolTimeoutSec === undefined ? {} : { timeout: Math.round(s.toolTimeoutSec * 1000) };
  if (s.type === "http") return { type: "http", url: s.url, ...(s.headers ? { headers: s.headers } : {}), ...timeout };
  return { type: "stdio", command: s.command, ...(s.args ? { args: s.args } : {}), ...(s.env ? { env: s.env } : {}), ...timeout };
}

/**
 * The `--mcp-config` object: `providerOptions.claude.mcpConfig` with `mcpServers` added to its `mcpServers`. Undefined
 * when there is neither. A name in both is refused, so an auto-approved name always means the caller's own server.
 */
function mcpConfig(input: RunInput): Record<string, unknown> | undefined {
  const own = object(optionsFor(input, "claude", OPTION_KEYS).mcpConfig, "mcpConfig");
  // A stdio MCP server is a command that starts before any permission check.
  if (own) requireAccess(requireMachine(input.selection).access, ["full"], "mcpConfig");
  const servers = mcpServersFor(input, MCP_KINDS, undefined, MCP_KINDS);
  if (!servers.length) return own;
  const merged: Record<string, unknown> = { ...object(own?.mcpServers, "mcpConfig.mcpServers") };
  for (const [name, server] of servers) {
    if (Object.hasOwn(merged, name)) invalidOption(`MCP server "${name}" is in both mcpServers and providerOptions.claude.mcpConfig.`);
    merged[name] = claudeMcpServer(server);
  }
  return { ...own, mcpServers: merged };
}

/**
 * `systemFile` carries a long system prompt. Without it the prompt goes inline. `schemaOnStdin` leaves out
 * `--json-schema` when the schema goes in the `initialize` request instead (see `schemaInit`). `mcpFile` holds the MCP
 * config, from `mcpServers` or `providerOptions.claude.mcpConfig`, since its headers and env can carry secrets that argv
 * would show to other users. Without it the config goes inline, which only a caller that reads the arguments should do.
 */
export function buildArgs(input: RunInput, systemFile?: string, schemaOnStdin = schemaInit(input) !== undefined, mcpFile?: string): string[] {
  const { selection } = input;
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model", cliModel(selection),
    "--permission-mode", PERMISSION_MODE[requireMachine(selection).access],
  ];
  if (selection.effort) args.push("--effort", selection.effort);
  if (selection.access === "none") args.push(...NO_TOOLS);
  if (skipsFolder(input)) args.push(...USER_SETTINGS_ONLY);
  if (keepsInstructions(input)) args.push(flag("--add-dir", requireMachine(selection).cwd));
  // `none` replaces Claude Code's coding-agent prompt. Other levels keep it and append.
  if (input.system) {
    const flag = selection.access === "none" ? "--system-prompt" : "--append-system-prompt";
    args.push(systemFile ? `${flag}-file` : flag, systemFile ?? input.system);
  }
  if (input.responseSchema && !schemaOnStdin) args.push("--json-schema", JSON.stringify(input.responseSchema.schema));
  if (usesPromptTool(input)) args.push("--permission-prompt-tool", "stdio");
  if (input.sessionId) args.push(flag("--resume", input.sessionId));
  // `none` has no tools, so no command runs and the sandbox would only be one more thing that can fail to start.
  if (input.sandbox && selection.access !== "none") args.push(flag("--settings", JSON.stringify(SANDBOX_SETTINGS)));
  args.push(...optionArgs(input, mcpFile));
  return args;
}

/**
 * `--json-schema` takes only inline JSON, so a schema too long for argv goes in the stream-json `initialize` control
 * request instead, the way the Agent SDK sends it. Returns that stdin line, or undefined when the flag is enough.
 */
function schemaInit(input: RunInput): string | undefined {
  if (!input.responseSchema || !needsArgFile(JSON.stringify(input.responseSchema.schema))) return undefined;
  const request = { subtype: "initialize", jsonSchema: input.responseSchema.schema };
  return JSON.stringify({ type: "control_request", request_id: "cli-funnel-init", request });
}

const OPTION_KEYS = ["allowedTools", "disallowedTools", "addDirs", "mcpConfig", "strictMcp", "agents", "fallbackModel", "maxBudgetUsd", "forkSession", "forwardSubagentText", "forwardSubagentTools", "betas", "ephemeral"];
const AGENT_KEYS = ["description", "prompt", "tools", "disallowedTools", "model"];
const NOT_NONE = ACCESS_LEVELS.filter((a) => a !== "none");

/** Checks one custom subagent. Other keys, such as `permissionMode`, `mcpServers` or `hooks`, could widen access. */
function agentDefinition(name: string, value: unknown): Record<string, unknown> {
  const where = `agents.${name}`;
  const def = object(value, where)!;
  const unknown = Object.keys(def).filter((k) => !AGENT_KEYS.includes(k));
  if (unknown.length) invalidOption(`Unknown key ${unknown.join(", ")} in ${where}. Known: ${AGENT_KEYS.join(", ")}.`);
  if (!str(def.description, `${where}.description`) || !str(def.prompt, `${where}.prompt`)) {
    invalidOption(`${where} needs a description and a prompt.`);
  }
  stringList(def.tools, `${where}.tools`);
  stringList(def.disallowedTools, `${where}.disallowedTools`);
  str(def.model, `${where}.model`);
  return def;
}

/**
 * Flags for `providerOptions.claude`. Throws `invalid-selection` when an option would widen `selection.access`.
 * Values use the `--flag=value` form, so a value that starts with a dash is never read as a flag.
 */
function optionArgs(input: RunInput, mcpFile?: string): string[] {
  const o = optionsFor(input, "claude", OPTION_KEYS);
  const { access } = requireMachine(input.selection);
  const args: string[] = [];
  const allowed = stringList(o.allowedTools, "allowedTools");
  if (allowed) {
    requireAccess(access, ["full"], "allowedTools");
    for (const t of allowed) args.push(flag("--allowed-tools", t));
  }
  for (const t of stringList(o.disallowedTools, "disallowedTools") ?? []) args.push(flag("--disallowed-tools", t));
  const dirs = dirList(o.addDirs, "addDirs");
  if (dirs) {
    requireAccess(access, NOT_NONE, "addDirs");
    for (const d of dirs) args.push(flag("--add-dir", d));
  }
  const mcp = mcpConfig(input);
  if (mcp) args.push(flag("--mcp-config", mcpFile ?? JSON.stringify(mcp)));
  // Only the servers of this run start, none of the user's. It narrows what runs, so every level accepts it, and `none` already has it.
  if (bool(o.strictMcp, "strictMcp") && access !== "none") args.push("--strict-mcp-config");
  // `none` has no built-in tools and no prompts, so the caller's servers are allowed by name, all of their tools. `--strict-mcp-config` keeps the user's own servers out.
  if (access === "none") for (const [name] of mcpServersFor(input, MCP_KINDS, undefined, MCP_KINDS)) args.push(flag("--allowed-tools", `mcp__${name}`));
  const agents = object(o.agents, "agents");
  if (agents) {
    requireAccess(access, NOT_NONE, "agents");
    for (const [name, def] of Object.entries(agents)) agentDefinition(name, def);
    args.push(flag("--agents", JSON.stringify(agents)));
  }
  const fallback = str(o.fallbackModel, "fallbackModel");
  if (fallback) args.push(flag("--fallback-model", fallback));
  const budget = positive(o.maxBudgetUsd, "maxBudgetUsd");
  if (budget !== undefined) args.push(flag("--max-budget-usd", budget));
  if (bool(o.forkSession, "forkSession")) {
    if (!input.sessionId) invalidOption("forkSession needs a sessionId to fork from.");
    args.push("--fork-session");
  }
  if (bool(o.forwardSubagentText, "forwardSubagentText")) args.push("--forward-subagent-text");
  // Claude Code sends subagent tool calls without a flag. Checked here so a bad value fails like the other options.
  bool(o.forwardSubagentTools, "forwardSubagentTools");
  for (const b of stringList(o.betas, "betas") ?? []) args.push(flag("--betas", b));
  if (unsaved(input, bool(o.ephemeral, "ephemeral"))) args.push("--no-session-persistence");
  return args;
}

/** The subagent messages the run's parser keeps: their text with `--forward-subagent-text`, and their tool calls. */
export const forwardsSubagents = (input: RunInput): ForwardSubagents => ({
  text: input.providerOptions?.claude?.forwardSubagentText === true,
  tools: input.providerOptions?.claude?.forwardSubagentTools === true,
});

/** Plain text, or content blocks when images are attached. Same block shape as the Messages API. */
export function userContent(input: RunInput): string | unknown[] {
  if (input.compact) return "/compact";
  if (!input.attachments?.length) return input.prompt;
  return [
    ...input.attachments.map((a) => ({ type: "image", source: { type: "base64", media_type: a.mediaType, data: a.data } })),
    { type: "text", text: input.prompt },
  ];
}

/** The stdin line that starts a turn. */
export const userMessage = (input: RunInput): string =>
  JSON.stringify({ type: "user", message: { role: "user", content: userContent(input) } });

/**
 * Checks the run and starts Claude Code. A long system prompt would hit the argv size limit, so it goes through a
 * private temp file; so does the MCP config, which can carry secrets. The CLI reads both at startup,
 * and the caller runs `removeFiles` once the first turn ends. `apiKey` goes in the CLI's environment, never in argv.
 * `signal` stops the process. A live session leaves it out: its process outlives the turn.
 */
export async function launchClaude(input: RunInput, signal?: AbortSignal): Promise<{ proc: Streamed; removeFiles: () => Promise<void> }> {
  const bin = findBinary(BIN);
  if (!bin) throw new FunnelError("Claude Code is not installed.", "not-installed");
  if (input.selection.access === "supervised" && !input.onApproval) {
    throw new FunnelError('Access "supervised" needs an onApproval handler.', "invalid-selection");
  }
  const files: ArgFile[] = [];
  const removeFiles = async () => {
    await Promise.all(files.map((f) => f.remove()));
  };
  const init = schemaInit(input);
  let proc: Streamed;
  try {
    const systemFile = input.system && needsArgFile(input.system) ? await writeArgFile("system-prompt.txt", input.system) : undefined;
    if (systemFile) files.push(systemFile);
    // Whichever option supplied the config, its headers and env can carry secrets, so it never goes inline.
    const merged = mcpConfig(input);
    const mcp = merged ? await writeArgFile("mcp.json", JSON.stringify(merged)) : undefined;
    if (mcp) files.push(mcp);
    const args = buildArgs(input, systemFile?.path, init !== undefined, mcp?.path);
    // In print mode Claude Code uses ANTHROPIC_API_KEY from its environment over the saved login, with no approval step.
    // Sonnet 5 and Opus 5.5 get the task tools, and so `plan` events, only with this variable.
    const todo = input.planTool && input.selection.access !== "none" ? { CLAUDE_CODE_ENABLE_TODO_TOOLS: "1" } : {};
    const instructions = keepsInstructions(input) ? ADD_DIR_INSTRUCTIONS : {};
    const env = { ...input.env, ...todo, ...instructions, ...(input.apiKey ? { ANTHROPIC_API_KEY: input.apiKey } : {}) };
    proc = spawnStream(bin, args, { cwd: input.selection.cwd, env, signal, closeStdin: false });
  } catch (err) {
    await removeFiles();
    throw err;
  }
  if (init) proc.write(init);
  return { proc, removeFiles };
}

/** Two usages added up, for a funnel turn that spans more than one Claude Code turn. */
function addUsage(a: Usage | undefined, b: Usage): Usage {
  if (!a) return b;
  const out: Usage = { ...b };
  for (const k of Object.keys(a) as (keyof Usage)[]) out[k] = (a[k] ?? 0) + (b[k] ?? 0);
  return out;
}

/**
 * Reads one turn from `lines`: answers control requests and yields events up to and including `result`.
 * `state.finished` is set before a terminal event is yielded, since a consumer that stops at `done` never comes back.
 * `onResult` runs when the last `result` arrives, before its events are yielded. `track` lives as long as the process.
 * With `input.verbose` each line, and the stderr printed before it, is yielded as `raw` events first.
 *
 * `steers` holds the messages a live session added to this turn. When a `result` arrives while one of them is still
 * queued, Claude Code answers it next as a turn of its own, so the funnel turn goes on through that turn: the `done` of
 * the earlier result is held back, its usage is added to the next one, and the next turn's `init` is skipped.
 *
 * Warnings, from stderr (see `watchStderr`) and from `notification` messages, are yielded as `warning` events after the
 * turn's `session` event and its `access.reduced`, and later ones after the stdout line that follows them. Stderr comes
 * through another pipe, so they are held until then. A warning whose continuation line may still come is held until
 * the next line that does not continue it, or until the terminal event, which yields every warning just before it.
 * A run that ends without a `session` event yields them just before its last event.
 */
export async function* claudeTurn(
  proc: Pick<Streamed, "write" | "exited" | "stderr" | "onStderr">,
  lines: AsyncIterable<unknown>,
  input: RunInput,
  forward: ForwardSubagents,
  state: { finished: boolean },
  track: ClaudeTrack,
  onResult?: () => void,
  steers?: Steers,
): AsyncGenerator<FunnelEvent> {
  const { cwd, access } = requireMachine(input.selection);
  const tap = rawTap("claude", input, proc);
  const warnings = (final = false): FunnelEvent[] =>
    (final ? track.notices.take() : track.notices.takeComplete()).map((message) => ({ type: "warning", message }));
  let started = false;
  track.manual = input.compact === true;
  track.compacting = false;
  let compacted = false;
  // What earlier results of this funnel turn left to report, while a steer message runs as a turn of its own.
  let held: { done?: Extract<FunnelEvent, { type: "done" }>; usage?: Usage; denied: boolean } = { denied: false };
  const heldUsage = function* (): Generator<FunnelEvent> {
    if (held.usage) yield { type: "usage", usage: held.usage };
    held.usage = undefined;
  };
  try {
    for await (const raw of lines) {
      const msg = raw as Record<string, any>;
      if (tap) {
        if (msg.type === "result") yield* await tap.settle();
        yield* tap.events(raw);
      }
      if (msg.type === "control_request") {
        yield* answerControlRequest(proc, msg, input, track);
        continue;
      }
      if (steers && msg.type === "command_lifecycle") {
        steers.lifecycle(String(msg.command_uuid), String(msg.state));
        // A steer message dropped before any turn took it in gets no result. With nothing else on the way, the turn ends.
        if (held.done && steers.idle) {
          steers.ended = true;
          yield* heldUsage();
          yield* warnings(true);
          state.finished = true;
          yield held.done;
          return;
        }
        continue;
      }
      // The turn that answers a late steer message reports the same session again. It is the same funnel turn.
      if (held.done && msg.type === "system" && msg.subtype === "init") continue;
      const events = parseClaudeMessage(raw, forward, track, access);
      // True when a steer message is still queued: Claude Code answers it in a turn of its own after this result.
      const more = msg.type === "result" && steers !== undefined && steers.result(msg.user_message_uuids) && !events.some((e) => e.type === "error");
      if (msg.type === "result" && !more) {
        if (steers) steers.ended = true;
        onResult?.();
      }
      for (let e of events) {
        if (e.type === "warning") {
          // Queued with the stderr warnings, so none comes before `session`.
          track.notices.add(e.message);
          continue;
        }
        // A subagent's edits are not tracked as the run's file changes.
        if (e.type === "tool.start" && !e.parentId) {
          // The kind of a file change depends on whether the file was there before the tool ran.
          const path = editPath(e.name, e.input, cwd);
          if (path) track.edits.set(e.id, { path, existed: existsSync(path) });
        }
        if (e.type === "compaction" && e.status === "done") compacted = true;
        // With nothing to shorten, `/compact` answers with a sentence and a successful result.
        if (e.type === "done" && input.compact && !compacted) {
          e = { type: "error", message: e.text || "Claude Code did not shorten the conversation.", code: "cli-failed" };
        }
        // The result counts no tokens for `/compact`, which does take a model call. Its `modelUsage` adds up every run of
        // the session, so it cannot tell what this one took either.
        if (e.type === "usage" && input.compact && !e.usage.totalTokens) continue;
        if (more && e.type === "usage") {
          held.usage = addUsage(held.usage, e.usage);
          continue;
        }
        if (more && e.type === "done") {
          // A denial from any result of the turn decides the finish reason, whichever path ends the turn.
          const denied = held.denied || e.finishReason === "denied";
          held = { ...held, done: denied && e.finishReason === "stop" ? { ...e, finishReason: "denied" } : e, denied };
          continue;
        }
        if (e.type === "usage") {
          e = { type: "usage", usage: addUsage(held.usage, e.usage) };
          held.usage = undefined;
        }
        if (e.type === "done" && held.denied && e.finishReason === "stop") e = { ...e, finishReason: "denied" };
        let out = e;
        if (e.type === "error" && !msg.result) {
          // A run that fails before its first turn, such as a sandbox that cannot start, prints the reason on stderr.
          await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 1000).unref())]);
          const tail = stderrTail(proc.stderr());
          if (tail) out = { ...e, message: `${e.message} ${tail}` };
        }
        if (e.type === "done" || e.type === "error") {
          yield* unfinishedCompaction(track);
          yield* heldUsage();
          // After the wait above, so a warning the CLI wrote last is in.
          yield* warnings(true);
          state.finished = true;
        }
        if (e.type === "session") started = true;
        yield out;
      }
      if (started && !state.finished) yield* warnings();
      if (msg.type === "result" && !more) return;
    }
    // The CLI exited before its result. Its last stderr lines often say why.
    if (tap) yield* tap.events();
    yield* unfinishedCompaction(track);
    // The turn of an earlier result did finish, so its tokens count even though the funnel turn did not.
    yield* heldUsage();
    yield* warnings(true);
  } finally {
    tap?.close();
  }
}

/**
 * Starts collecting the warnings in the process's stderr into `track.notices`, with the run's secrets masked. Call the
 * returned function to stop. A one-shot run does that when it ends. A live session keeps listening, so the warnings
 * the CLI prints at startup, before the first turn reads, wait for that turn and are reported once.
 */
export function watchStderr(proc: Pick<Streamed, "onStderr">, input: RunInput, track: ClaudeTrack): () => void {
  return proc.onStderr((line) => track.notices.push(line), runSecrets(input));
}

async function* run(input: RunInput): AsyncGenerator<FunnelEvent> {
  const { proc, removeFiles } = await launchClaude(input, input.signal);
  proc.write(userMessage(input));
  const state = { finished: false };
  const track = newClaudeTrack();
  const unwatch = watchStderr(proc, input, track);
  try {
    // Claude Code waits on stdin for another turn until it closes, so close it as soon as the result arrives.
    yield* claudeTurn(proc, proc.lines, input, forwardsSubagents(input), state, track, () => proc.closeStdin());
  } finally {
    unwatch();
    proc.closeStdin();
    // After a result Claude Code exits on its own once stdin closes. Give it a moment to save the session, then stop it.
    if (state.finished) setTimeout(() => proc.kill(), 2000).unref();
    else proc.kill();
    await removeFiles();
  }
  if (!state.finished) yield await exitedEarly(proc, "Claude Code", () => input.signal?.aborted);
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * AskUserQuestion's input as a QuestionRequest, or undefined when it has no questions. Question ids are the
 * question's position. Claude Code always lets the user type an answer of their own, so `allowOther` is always true.
 */
export function questionRequest(id: string, input: unknown): QuestionRequest | undefined {
  if (!isObj(input) || !Array.isArray(input.questions) || !input.questions.length) return undefined;
  const questions = input.questions.map((q, i): Question => {
    const o = isObj(q) ? q : {};
    const options = (Array.isArray(o.options) ? o.options : []).flatMap((opt) =>
      isObj(opt) && typeof opt.label === "string" ? [{ label: opt.label, ...(typeof opt.description === "string" ? { description: opt.description } : {}) }] : [],
    );
    return {
      id: String(i),
      ...(typeof o.header === "string" ? { header: o.header } : {}),
      question: typeof o.question === "string" ? o.question : "",
      options,
      multiSelect: o.multiSelect === true,
      allowOther: true,
    };
  });
  return { id, questions };
}

/**
 * Answers in the shape AskUserQuestion reads from `updatedInput.answers`: keyed by question text, with several
 * answers joined by ", ". Questions with no answer are left out.
 */
export function questionAnswers(request: QuestionRequest, answers: QuestionAnswers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const q of request.questions) {
    const a = answers[q.id];
    if (a?.length) out[q.question] = a.join(", ");
  }
  return out;
}

/** What the CLI tells the model when it denies a prompt by itself. Used for prompts the caller is not asked about. */
const notGranted = (tool: string) => `Claude requested permissions to use ${tool}, but you haven't granted it yet.`;

/**
 * Answers one `control_request` from Claude Code. With `onQuestion`, AskUserQuestion is yielded as `question.request`
 * and allowed with the answers. Tools of an auto-approved MCP server are allowed. Other tool approvals are yielded as
 * `approval.request` and answered with the caller's decision, or denied when the caller is not asked at this level.
 * When the run is cancelled or the CLI exits while waiting, nothing is answered: the caller's loop ends with the
 * process and reports why.
 */
async function* answerControlRequest(proc: Pick<Streamed, "write" | "exited">, msg: Record<string, any>, input: RunInput, track: ClaudeTrack): AsyncGenerator<FunnelEvent> {
  const req = msg.request ?? {};
  if (req.subtype !== "can_use_tool") {
    proc.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: msg.request_id, error: "unsupported request" } }));
    return;
  }
  const id = String(req.tool_use_id ?? msg.request_id);
  const tool = String(req.tool_name);
  const reply = (response: Obj) => proc.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response } }));
  const deny = (message: string) => {
    track.declined.add(id);
    reply({ behavior: "deny", message });
  };

  const question = tool === "AskUserQuestion" && input.onQuestion ? questionRequest(id, req.input) : undefined;
  if (question) {
    yield { type: "question.request", request: question };
    const answers = await awaitReply(input, askQuestion(input, question), proc.exited);
    if (answers === undefined) return;
    if (answers === null) return deny("The user did not answer.");
    return reply({ behavior: "allow", updatedInput: { ...req.input, answers: questionAnswers(question, answers) } });
  }

  // `dynamic` servers come from --mcp-config, and a name there is either the caller's or refused (see `mcpConfig`).
  // The request names the server as configured, so another server whose tool names look the same does not match.
  const server = isObj(req.mcp_server) ? req.mcp_server : undefined;
  if (server?.source === "dynamic" && autoApproved(input).has(String(server.name))) return reply({ behavior: "allow", updatedInput: req.input });

  if (!asksCaller(input)) return deny(notGranted(tool));
  const request = { id, tool, input: req.input, description: req.description };
  yield { type: "approval.request", request };
  const decision = await awaitReply(input, askApproval(input, request), proc.exited);
  if (decision === undefined) return;
  if (decision.decision === "allow") reply({ behavior: "allow", updatedInput: decision.updatedInput ?? req.input });
  else deny(decision.message ?? "Denied by the user.");
}

/** Waits for the caller's answer, or undefined once the run is aborted or the CLI has exited. */
async function awaitReply<T>(input: RunInput, answer: Promise<T>, exited: Promise<unknown>): Promise<T | undefined> {
  const signal = input.signal;
  if (signal?.aborted) return undefined;
  let onAbort!: () => void;
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([answer, aborted, exited.then(() => undefined)]);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

async function authStatus(): Promise<AuthStatus> {
  const bin = findBinary(BIN);
  if (!bin) return { loggedIn: false, detail: "Claude Code is not installed." };
  const res = await exec(bin, ["auth", "status"], { timeoutMs: 15_000 });
  try {
    const j = JSON.parse(res.stdout);
    return { loggedIn: j.loggedIn === true, method: j.authMethod, account: j.email, plan: j.subscriptionType };
  } catch {
    return { loggedIn: false, detail: (res.stderr || res.stdout).trim() || undefined };
  }
}

/** How long `rateLimits` waits for the CLI to answer, the same as Codex's calls. */
const USAGE_TIMEOUT_MS = 30_000;
/** How long `models` waits. Shorter, because the check before a run needs the list and the manifest can stand in. */
const MODELS_TIMEOUT_MS = 10_000;
const CONTROL_REQUEST_ID = "cli-funnel-control";

/**
 * Starts the CLI, sends one control request, reads the answer and stops it. No model turn runs. The tool, MCP and
 * settings flags are the ones access `none` uses: nothing of the user's starts. `name` says which request it is in the
 * errors. No answer, an error answer, or a CLI that exits first all mean this version does not support the request.
 */
async function controlRequest(name: string, request: Record<string, unknown>, options: ProcessOptions, timeoutMs: number): Promise<unknown> {
  const bin = findBinary(BIN);
  if (!bin) throw new FunnelError("Claude Code is not installed.", "not-installed");
  const args = [...NO_TOOLS, "--no-session-persistence", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];
  const proc = spawnStream(bin, args, { env: options.env, signal: options.signal, closeStdin: false });
  // The CLI's error text and stderr can hold account details and the caller's secrets, so none of it goes into a message.
  const unsupported = (message: string) => new FunnelError(message, "unsupported");
  let timer: NodeJS.Timeout | undefined;
  try {
    proc.write(JSON.stringify({ type: "control_request", request_id: CONTROL_REQUEST_ID, request }));
    const answer = (async () => {
      for await (const raw of proc.lines) {
        const response = isObj(raw) && raw.type === "control_response" && isObj(raw.response) ? raw.response : undefined;
        if (response?.request_id !== CONTROL_REQUEST_ID) continue;
        if (response.subtype !== "success") throw unsupported(`This Claude Code version does not answer ${name} requests.`);
        return response.response;
      }
      throw unsupported(`Claude Code exited before it answered the ${name} request.`);
    })();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(unsupported(`Claude Code did not answer the ${name} request in ${timeoutMs / 1000} s.`)), timeoutMs);
    });
    return await Promise.race([answer, timeout]);
  } catch (e) {
    if (options.signal?.aborted) throw new FunnelError("The request was aborted.", "aborted");
    throw e;
  } finally {
    clearTimeout(timer);
    proc.closeStdin();
    proc.kill();
  }
}

/**
 * The plan's usage, from the `get_usage` control request. The request is experimental in the CLI ("the shape may
 * change"). `skip_behaviors` stops the CLI from scanning local transcripts.
 */
export const readUsage = async (options: ProcessOptions = {}, timeoutMs = USAGE_TIMEOUT_MS): Promise<RateLimits> =>
  parseUsage(await controlRequest("usage", { subtype: "get_usage", skip_behaviors: true }, options, timeoutMs));

/** The last answer with models in it, and the binary that gave it. */
let lastAnswer: { bin: string | undefined; response: unknown } | undefined;

/**
 * The models the installed CLI offers, from its answer to `initialize`, with the manifest's entries it does not name
 * after them. Signed out, the CLI names only the newest model of each family. A CLI that does not answer this time
 * keeps the models it named before, so one slow start does not refuse a model that was just picked. If it never
 * answered, the list is the manifest alone.
 */
export async function readModels(ctx?: ProviderContext, timeoutMs = MODELS_TIMEOUT_MS): Promise<ModelInfo[]> {
  const bin = findBinary(BIN);
  const [response, manifest] = await Promise.all([
    controlRequest("model list", { subtype: "initialize" }, {}, timeoutMs).catch(() => undefined),
    manifestModels("claude", ctx?.manifestUrl, claudeProvider.detect().then((i) => i.version)),
  ]);
  const live = parseModels(response, manifest);
  if (live.length) lastAnswer = { bin, response };
  else if (lastAnswer?.bin === bin) live.push(...parseModels(lastAnswer?.response, manifest));
  return mergeModels(live, manifest);
}

export const claudeProvider: Provider = {
  id: "claude",
  displayName: "Claude Code",
  // `/feedback` and `/bug` work only in the interactive terminal, behind a consent screen.
  feedbackChannel: FEEDBACK_CHANNELS.claudeCode,
  capabilities,
  detect: () => detectInstallation(BIN, TESTED_RANGE),
  authStatus,
  // `claude auth login` opens the browser itself and prints a fallback link.
  login: (options) => spawnLogin(BIN, ["auth", "login"], authStatus, { signal: options?.signal, opensBrowser: true }),
  logout: () => runLogout(BIN, ["auth", "logout"]),
  update: () => runUpdate(BIN, ["update"]),
  models: (ctx?: ProviderContext) => readModels(ctx),
  run,
  openSession: openClaudeSession,
  rateLimits: (options) => readUsage(options),
};
