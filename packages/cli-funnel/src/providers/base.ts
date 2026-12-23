import type { ChildProcess } from "node:child_process";
import { Channel } from "../util/channel.js";
import { compareVersions, exec, firstUrl, parseVersion, resolveBinary, start, terminate, type ExecResult, type Streamed } from "../util/process.js";
import {
  FunnelError,
  type ApprovalReply,
  type ApprovalRequest,
  type AuthStatus,
  type FinishReason,
  type FunnelEvent,
  type Installation,
  type ProviderId,
  type LoginEvent,
  type LoginSession,
  type QuestionAnswers,
  type QuestionRequest,
  type RunResult,
  type RunInput,
  type UpdateResult,
} from "../types.js";
import { parseJsonAnswer } from "./prompt.js";
import { isObject } from "../util/is-object.js";
import { mask, runSecrets } from "../util/redact.js";

function binaryEnvVar(binary: string): string {
  return `CLI_FUNNEL_${binary.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_BIN`;
}

export function findBinary(binary: string): string | undefined {
  return resolveBinary(binary, binaryEnvVar(binary));
}

/** The version `--version` prints, or undefined when the CLI does not answer. */
async function readVersion(path: string): Promise<string | undefined> {
  const res = await exec(path, ["--version"], { timeoutMs: 10_000 }).catch(() => undefined);
  return res ? parseVersion(res.stdout + res.stderr) : undefined;
}

export async function detectInstallation(binary: string, testedRange: Installation["testedRange"]): Promise<Installation> {
  const path = findBinary(binary);
  if (!path) return { installed: false, testedRange };
  const version = await readVersion(path);
  const withinTestedRange =
    version === undefined
      ? undefined
      : compareVersions(version, testedRange.min) >= 0 &&
        (!testedRange.maxExclusive || compareVersions(version, testedRange.maxExclusive) < 0);
  return { installed: true, path, version, testedRange, withinTestedRange };
}

/** How long a login may wait for the user before it gives up. */
export const LOGIN_TIMEOUT_MS = 10 * 60_000;

/**
 * Login by spawning the CLI's own login command and watching its output for a URL.
 * Providers with a different flow return their own LoginSession instead.
 * `opensBrowser` marks CLIs that open the sign-in page themselves, so `open-url` carries `opened: true`
 * and a host app does not open a second tab.
 */
export function spawnLogin(
  binary: string,
  args: string[],
  readStatus: () => Promise<AuthStatus>,
  opts: { env?: Record<string, string>; signal?: AbortSignal; opensBrowser?: boolean; timeoutMs?: number } = {},
): LoginSession {
  const channel = new Channel<LoginEvent>();
  const path = findBinary(binary);
  let child: ChildProcess | undefined;
  let cancelled = false;
  let finished = false;
  const finish = (event?: LoginEvent) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (event && !cancelled) channel.push(event);
    channel.end();
  };
  let timer: NodeJS.Timeout | undefined;

  if (!path) {
    finish({ type: "error", message: `${binary} is not installed.` });
  } else {
    const started = start(path, args, { env: opts.env, signal: opts.signal });
    child = started.child;
    timer = setTimeout(() => {
      if (child) terminate(child);
      finish({ type: "error", message: "Timed out waiting for sign-in." });
    }, opts.timeoutMs ?? LOGIN_TIMEOUT_MS);
    const seen = new Set<string>();
    // Output arrives in arbitrary chunks. URLs are read from whole lines so a link split across two chunks is not
    // reported half-finished; a prompt waiting for input has no newline, so it is checked as it arrives.
    const pending = { stdout: "", stderr: "" };
    const scanLine = (line: string) => {
      const url = firstUrl(line);
      if (url && !seen.has(url)) {
        seen.add(url);
        channel.push(opts.opensBrowser ? { type: "open-url", url, opened: true } : { type: "open-url", url });
      }
    };
    const scan = (stream: "stdout" | "stderr", text: string) => {
      channel.push({ type: "log", text });
      pending[stream] += text;
      const lines = pending[stream].split(/\r?\n/);
      pending[stream] = lines.pop() ?? "";
      for (const line of lines) scanLine(line);
      if (/paste|enter (the )?code|verification code/i.test(text)) {
        channel.push({ type: "code-prompt", message: text.trim() });
      }
    };
    child.stdout?.on("data", (d) => scan("stdout", String(d)));
    child.stderr?.on("data", (d) => scan("stderr", String(d)));
    // Without this listener a CLI that fails to start (missing file, permissions) throws in the host process.
    child.on("error", (error) => {
      started.release();
      finish({ type: "error", message: error.message });
    });
    child.on("close", async (code) => {
      started.release();
      scanLine(pending.stdout);
      scanLine(pending.stderr);
      if (finished) return;
      if (opts.signal?.aborted) return finish({ type: "error", message: "The operation was aborted" });
      const status = await readStatus().catch((): AuthStatus => ({ loggedIn: false }));
      finish(status.loggedIn ? { type: "done", status } : { type: "error", message: `Login did not complete (exit ${code}).` });
    });
  }

  return {
    [Symbol.asyncIterator]: () => channel[Symbol.asyncIterator](),
    sendCode: (code) => child?.stdin?.write(code + "\n"),
    // A cancelled login ends quietly: the caller asked for it, so it gets no error event.
    cancel: () => {
      cancelled = true;
      if (child) terminate(child);
      finish();
    },
  };
}

/**
 * A decision in its object form. Anything that is not "allow", "deny" or an object with `decision: "allow"` is a deny,
 * so a typo never allows a tool. A message that is not a non-empty string is dropped.
 */
export function approvalReply(decision: unknown): ApprovalReply {
  if (decision === "allow") return { decision: "allow" };
  if (typeof decision !== "object" || decision === null) return { decision: "deny" };
  const d = decision as Record<string, unknown>;
  const reply: ApprovalReply = { decision: d.decision === "allow" ? "allow" : "deny" };
  if (typeof d.message === "string" && d.message) reply.message = d.message;
  if (reply.decision === "allow" && d.updatedInput !== undefined) reply.updatedInput = d.updatedInput;
  return reply;
}

/** Asks the caller's `onApproval` and returns the object form. No handler, or one that throws or rejects, means deny. */
export async function askApproval(input: RunInput, request: ApprovalRequest): Promise<ApprovalReply> {
  if (!input.onApproval) return { decision: "deny" };
  try {
    return approvalReply(await input.onApproval(request));
  } catch {
    return { decision: "deny" };
  }
}

/**
 * Asks the caller's `onQuestion`. No handler, one that throws or rejects, or anything that is not an object of string
 * lists means null: the user did not answer. Answers to question ids the request did not ask are dropped.
 */
export async function askQuestion(input: RunInput, request: QuestionRequest): Promise<QuestionAnswers | null> {
  if (!input.onQuestion) return null;
  let raw: unknown;
  try {
    raw = await input.onQuestion(request);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const answers: QuestionAnswers = {};
  for (const q of request.questions) {
    const a = (raw as Record<string, unknown>)[q.id];
    if (Array.isArray(a) && a.every((s) => typeof s === "string")) answers[q.id] = a;
  }
  return answers;
}

/** Runs the CLI's own updater and reports the version before and after. */
export async function runUpdate(binary: string, updateArgs: string[]): Promise<UpdateResult> {
  const path = findBinary(binary);
  if (!path) return { changed: false, output: `${binary} is not installed.` };
  const from = await readVersion(path);
  const res = await exec(path, updateArgs, { timeoutMs: 600_000 });
  if (res.code !== 0) throw cliFailure(binary, "update", res);
  const to = await readVersion(path);
  return { from, to, changed: !!from && !!to && from !== to, output: (res.stdout + res.stderr).trim() };
}

export async function runLogout(binary: string, args: string[]): Promise<void> {
  const path = findBinary(binary);
  if (!path) return;
  const res = await exec(path, args, { timeoutMs: 30_000 });
  if (res.code !== 0) throw cliFailure(binary, "logout", res);
}

/** The error for a CLI command that failed. A null code means the timeout killed it. */
function cliFailure(binary: string, action: string, res: ExecResult): FunnelError {
  const detail = (res.stderr.trim() || res.stdout.trim()).slice(0, 500);
  return new FunnelError(detail || `${binary} ${action} failed (exit ${res.code}).`, "cli-failed");
}

/** The last lines of a CLI's stderr, joined on one line for an error message. */
export function stderrTail(stderr: string): string {
  return stderr.trim().split("\n").slice(-3).join(" ");
}

/**
 * The last event of a run whose CLI exited before its own terminal event: `cancelled` when `stopped()` says the caller
 * stopped it, else an error with the end of stderr.
 */
export async function exitedEarly(proc: Streamed, name: string, stopped: () => boolean | undefined): Promise<FunnelEvent> {
  const code = await proc.exited;
  if (stopped()) return { type: "done", text: "", finishReason: "cancelled" };
  const tail = stderrTail(proc.stderr());
  return {
    type: "error",
    message: `${name} exited (${code}) without a result.${tail ? ` ${tail}` : ""}`,
    code: /authentication required|not logged in/i.test(tail) ? "not-logged-in" : "cli-failed",
  };
}

/**
 * The `raw` event for one line a CLI printed. A stdout line that was not JSON (`{ __raw }` from `parseLine`) is sent as
 * the string. The run's own secrets are masked, so an API key the CLI echoes never reaches the event.
 */
export function rawEvent(provider: ProviderId, source: "stdout" | "stderr", line: unknown, input: Pick<RunInput, "apiKey" | "mcpServers" | "env">): FunnelEvent {
  const text = source === "stdout" && isObject(line) && Object.keys(line).length === 1 && typeof line.__raw === "string" ? line.__raw : undefined;
  return { type: "raw", provider, source, data: mask(text ?? line, runSecrets(input)) };
}

/** True for the event that ends a run. */
export const isTerminal = (e: FunnelEvent): boolean => e.type === "done" || e.type === "error";

/** How long a verbose run waits before its terminal event, so stderr written just before the last stdout line arrives. */
export const SETTLE_MS = 20;

/** How much stderr a `RawTap` holds while it waits for the next stdout line. Older lines are dropped beyond it. */
export const PENDING_STDERR_MAX = 1_048_576;

/**
 * The `raw` events of a verbose run that reads a CLI's stdout line by line. Stderr comes through another pipe, so its
 * lines wait here and go out before the next stdout line. At most PENDING_STDERR_MAX characters wait: a CLI that
 * writes more stderr than that before its next stdout line loses the oldest lines. Stderr printed after the run's
 * terminal event is not sent.
 */
export class RawTap {
  private readonly pending: string[] = [];
  private pendingSize = 0;
  private readonly off: () => void;

  constructor(
    private readonly provider: ProviderId,
    private readonly input: RunInput,
    proc: Pick<Streamed, "onStderr">,
  ) {
    // The lines come with the run's secrets already masked, so dropping one never leaves part of a secret behind.
    this.off = proc.onStderr((line) => {
      this.pending.push(line);
      this.pendingSize += line.length;
      while (this.pendingSize > PENDING_STDERR_MAX && this.pending.length > 1) this.pendingSize -= this.pending.shift()!.length;
    }, runSecrets(input));
  }

  /** Events for the stderr lines seen so far, then for the stdout `line` when there is one. */
  events(line?: unknown): FunnelEvent[] {
    const out = this.pending.splice(0).map((l) => rawEvent(this.provider, "stderr", l, this.input));
    this.pendingSize = 0;
    if (line !== undefined) out.push(rawEvent(this.provider, "stdout", line, this.input));
    return out;
  }

  /**
   * Waits SETTLE_MS, then returns the events for the stderr lines seen so far. Call it before a terminal event. The
   * timer stays referenced: the CLI may exit meanwhile, and the run must still reach its terminal event.
   */
  async settle(): Promise<FunnelEvent[]> {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    return this.events();
  }

  close(): void {
    this.off();
  }
}

/** A `RawTap` when the run is verbose, else undefined, so a normal run pays nothing. */
export const rawTap = (provider: ProviderId, input: RunInput, proc: Pick<Streamed, "onStderr">): RawTap | undefined =>
  input.verbose ? new RawTap(provider, input, proc) : undefined;

/** Folds events into an API-shaped result one at a time, so a caller never has to keep the events themselves. */
export interface RunFolder {
  /** Throws on an `error` event. */
  add(event: FunnelEvent): void;
  /** `finishReason` replaces the one the events carried, for a run that was cut off before its terminal event. */
  finish(finishReason?: FinishReason): RunResult;
}

export function createRunFolder(input: RunInput): RunFolder {
  const result: RunResult = {
    text: "",
    provider: input.selection.provider,
    model: input.selection.model,
    finishReason: "stop",
    toolCalls: [],
    deniedActions: [],
  };
  const tools = new Map<string, RunResult["toolCalls"][number]>();
  return {
    add(e) {
      switch (e.type) {
        case "session":
          result.sessionId = e.sessionId;
          if (e.model) result.model = e.model;
          if (e.auth) result.auth = e.auth;
          break;
        case "plan":
          result.plan = e.steps;
          break;
        case "file.change": {
          const { type: _, ...change } = e;
          (result.fileChanges ??= []).push(change);
          break;
        }
        case "text.delta":
          result.text += e.text;
          break;
        case "tool.start": {
          // A subagent's tool call is not one of the run's own.
          if (e.parentId) break;
          const call = { id: e.id, name: e.name, input: e.input, ...(e.mcp ? { mcp: e.mcp } : {}) };
          tools.set(e.id, call);
          result.toolCalls.push(call);
          break;
        }
        case "tool.end": {
          const call = tools.get(e.id);
          if (call && e.error) call.error = e.error;
          if (e.error?.startsWith("denied:")) result.deniedActions.push(call?.name ?? e.error.slice(7).trim());
          break;
        }
        case "tool_call":
          (result.pendingToolCalls ??= []).push({ id: e.id, name: e.name, input: e.input });
          break;
        case "usage":
          result.usage = e.usage;
          break;
        case "context": {
          const { type: _, ...context } = e;
          result.context = context;
          break;
        }
        case "compaction": {
          const { type: _, ...compaction } = e;
          if (e.status !== "started") (result.compactions ??= []).push(compaction);
          break;
        }
        case "limit": {
          const { type: _, ...limit } = e;
          result.limit ??= limit;
          break;
        }
        case "access.reduced": {
          const { type: _, ...reduced } = e;
          result.accessReduced ??= reduced;
          break;
        }
        case "warning":
          (result.warnings ??= []).push(e.message);
          break;
        case "retry":
          result.retries = (result.retries ?? 0) + 1;
          break;
        case "structured":
          result.structured = e.data;
          break;
        case "done":
          if (e.text) result.text = e.text;
          result.finishReason = e.finishReason;
          if (e.timeout) result.timeout = true;
          break;
        case "error":
          result.finishReason = "error";
          throw Object.assign(new Error(e.message), { code: e.code, ...(result.limit ? { limit: result.limit } : {}) });
      }
    },
    finish(finishReason) {
      if (finishReason) result.finishReason = finishReason;
      if (input.responseSchema && result.structured === undefined && (result.finishReason === "stop" || result.finishReason === "length")) {
        try {
          result.structured = parseJsonAnswer(result.text);
        } catch (err) {
          result.structuredError = `The answer is not JSON: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      return result;
    },
  };
}
