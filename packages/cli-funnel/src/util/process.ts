import { execFileSync, spawn, spawnSync, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, accessSync, constants, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join, win32 } from "node:path";
import { FunnelError } from "../types.js";
import { Channel } from "./channel.js";
import { parseLine } from "./ndjson.js";
import { mask } from "./redact.js";

const EXTRA_DIRS = [
  join(homedir(), ".local", "bin"),
  join(homedir(), ".bun", "bin"),
  join(homedir(), ".cursor", "bin"),
  join(homedir(), ".npm-global", "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
];

const MARK = "__CLI_FUNNEL_ENV__";
let shellPath: string[] | undefined;

/**
 * PATH as the user's login shell sets it, read once and cached. An app started from the macOS Dock,
 * Finder or a Linux desktop launcher inherits a minimal PATH without nvm, asdf, pnpm or Homebrew,
 * and then cannot find CLIs, or `node` for CLIs that are Node scripts. Windows GUI apps get the full
 * PATH already, so nothing runs there. Set CLI_FUNNEL_NO_SHELL_PATH=1 to skip it.
 */
export function loginShellPath(refresh = false): string[] {
  if (shellPath && !refresh) return shellPath;
  shellPath = [];
  if (process.platform === "win32" || process.env.CLI_FUNNEL_NO_SHELL_PATH === "1") return shellPath;
  const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
  try {
    // `env` prints PATH colon-separated in every shell, fish included. The markers skip anything
    // the user's rc files print. stdin is closed so an interactive shell cannot wait for input.
    const out = execFileSync(shell, ["-ilc", `echo ${MARK}; /usr/bin/env; echo ${MARK}`], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const line = out.split(MARK)[1]?.split("\n").find((l) => l.startsWith("PATH="));
    if (line) shellPath = line.slice(5).split(":").filter(Boolean);
  } catch {
    /* a broken or slow rc file leaves the process PATH as it was */
  }
  return shellPath;
}

/** Directories searched for CLIs, in order: the process PATH, the login shell PATH, then common install dirs. */
function searchPath(): string[] {
  return [...new Set([...(process.env.PATH ?? "").split(delimiter).filter(Boolean), ...loginShellPath(), ...EXTRA_DIRS])];
}

/**
 * Environment for a child CLI: the full search path, so Node-based CLIs find `node` too. The server token stays out,
 * because the CLI passes its environment on to the shell commands and MCP servers it starts, and an agent that runs
 * `env` would otherwise get a credential that outlives the run.
 */
export function childEnv(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  // Windows reads environment names without case, so `Cli_Funnel_Token` is the token there too.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "CLI_FUNNEL_TOKEN"));
  return { ...env, PATH: searchPath().join(delimiter), ...extra };
}

/** Finds a CLI on PATH, the login shell PATH and the usual install dirs. GUI apps often start with a thin PATH. */
export function resolveBinary(name: string, envVar?: string): string | undefined {
  const override = envVar ? process.env[envVar] : undefined;
  if (override && existsSync(override)) return override;
  const dirs = searchPath();
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        /* keep looking */
      }
    }
  }
  return undefined;
}

// Characters cmd.exe treats specially. Each one is escaped with ^ once the argument is quoted.
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/** Quotes one argument for `cmd.exe /d /s /c`, the way cross-spawn does. */
export function cmdQuote(arg: string): string {
  // One pass: a run of backslashes is doubled when a quote or the end of the argument follows it, and a quote gets a backslash.
  let out = "";
  let run = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      run++;
      continue;
    }
    out += ch === '"' ? "\\".repeat(run * 2) + '\\"' : "\\".repeat(run) + ch;
    run = 0;
  }
  out = `"${out}${"\\".repeat(run * 2)}"`;
  return out.replace(CMD_META, "^$1");
}

/**
 * The script an npm `.cmd` shim runs, so it can be started with Node directly. npm writes
 * `"%_prog%"  "%dp0%\node_modules\pkg\bin\cli.js" %*`; anything else returns undefined.
 */
export function shimTarget(shimPath: string, text?: string): string | undefined {
  let body = text;
  if (body === undefined) {
    try {
      body = readFileSync(shimPath, "utf8");
    } catch {
      return undefined;
    }
  }
  const match = body.match(/"%dp0%\\([^"]+\.(?:c|m)?js)"\s+%\*/i);
  return match ? win32.join(win32.dirname(shimPath), match[1]!) : undefined;
}

export interface Command {
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/**
 * How to start a CLI. Node refuses to spawn `.cmd` and `.bat` files without a shell (CVE-2024-27980), and npm installs
 * Codex and Claude Code on Windows as `.cmd` shims. A shim is run as `node script.js`, which also avoids cmd.exe's
 * 8191-character line limit. Any other batch file goes through `cmd.exe /d /s /c` with every argument quoted.
 */
export function cliCommand(file: string, args: string[], platform: NodeJS.Platform = process.platform): Command {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(file)) return { file, args };
  const script = shimTarget(file);
  if (script) {
    const bundled = win32.join(win32.dirname(file), "node.exe");
    return { file: existsSync(bundled) ? bundled : (resolveBinary("node") ?? "node"), args: [script, ...args] };
  }
  const line = [file.replace(CMD_META, "^$1"), ...args.map(cmdQuote)].join(" ");
  return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
}

/** How long a CLI gets to exit after SIGTERM before it gets SIGKILL. */
const KILL_GRACE_MS = 3000;

const live = new Set<ChildProcess>();
let exitHook = false;

/** Spawn options that put a CLI in its own process group on POSIX, so `terminate` reaches the MCP servers and shells it started. */
function groupOptions(): { detached: boolean } {
  if (!exitHook) {
    exitHook = true;
    // A detached group does not die with the host on its own. Kill what is left when the host exits normally.
    process.once("exit", () => {
      for (const child of live) signal(child, "SIGKILL");
    });
  }
  return { detached: process.platform !== "win32" };
}

function track(child: ChildProcess): void {
  live.add(child);
  child.once("close", () => live.delete(child));
  child.once("error", () => live.delete(child));
}

const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

function signal(child: ChildProcess, sig: NodeJS.Signals): void {
  if (child.pid === undefined || !running(child)) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, sig);
    else {
      // Windows has no process groups and child.kill() ends only the child itself. taskkill /T ends its descendants
      // too, so a wrapper (cmd.exe, a shell) cannot leave the real CLI running with stdout open.
      // It runs synchronously, so it also works from the exit hook, and before the wrapper is gone.
      const killed = spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 5_000 });
      if (killed.status !== 0) child.kill(sig);
    }
  } catch {
    // The group is gone already, or the child was not started in its own group.
    child.kill(sig);
  }
}

/**
 * Stops a CLI and everything it started: SIGTERM to its process group, then SIGKILL if it is still running after
 * `graceMs`. A CLI that traps SIGTERM, or a grandchild that holds stdout open, cannot keep the run alive.
 */
export function terminate(child: ChildProcess, graceMs = KILL_GRACE_MS): void {
  if (!running(child)) return;
  signal(child, "SIGTERM");
  const timer = setTimeout(() => signal(child, "SIGKILL"), graceMs);
  timer.unref();
  child.once("close", () => clearTimeout(timer));
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

export interface ExecOptions {
  /** `spawnStream` only: the most characters of one stdout line it holds back. See `MAX_STDOUT_LINE`. */
  maxLineChars?: number;
  cwd?: string;
  env?: Record<string, string | undefined>;
  input?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Windows: pass the arguments to the program as they are, with no quoting. For `cmd.exe /s /c "<line>"`, which reads the line itself. */
  verbatim?: boolean;
}

/**
 * Starts a CLI in its own process group and tracks it, so the exit hook stops it with the host. Aborting `signal`
 * stops it with `terminate`. `release` removes the abort listener; call it once the process has exited.
 */
export function start(
  file: string,
  args: string[],
  opts: Pick<ExecOptions, "cwd" | "env" | "signal" | "verbatim"> = {},
): { child: ChildProcessWithoutNullStreams; release(): void } {
  const command = cliCommand(file, args);
  const child = spawn(command.file, command.args, {
    windowsVerbatimArguments: opts.verbatim || command.windowsVerbatimArguments,
    cwd: opts.cwd,
    env: childEnv(opts.env),
    stdio: ["pipe", "pipe", "pipe"],
    ...groupOptions(),
  });
  track(child);
  child.stdin.on("error", () => {});
  const onAbort = () => terminate(child);
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });
  return { child, release: () => opts.signal?.removeEventListener("abort", onAbort) };
}

/** Runs a command to completion. Never throws on a non-zero exit. */
export function exec(file: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const { child, release } = start(file, args, opts);
    let stdout = "";
    let stderr = "";
    const timer = opts.timeoutMs ? setTimeout(() => terminate(child), opts.timeoutMs) : undefined;
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const cleanup = () => {
      clearTimeout(timer);
      release();
    };
    child.on("error", (e) => {
      cleanup();
      reject(e);
    });
    child.on("close", (code) => {
      cleanup();
      resolve({ stdout, stderr, code });
    });
    child.stdin.end(opts.input ?? "");
  });
}

export interface Streamed {
  child: ChildProcess;
  /** Parsed JSON objects from stdout, one per line. Non-JSON lines are yielded as `{ __raw: line }`. */
  lines: AsyncIterable<unknown>;
  /** The last STDERR_KEEP characters of stderr so far. */
  stderr(): string;
  /**
   * Calls `listener` with each line of stderr from now on, without the line break. A last line with no line break comes
   * when the process exits. A line longer than STDERR_LINE_MAX comes in pieces. `secrets` are masked in each whole line
   * before it is cut, so no piece holds part of one. Returns a function that stops the calls.
   */
  onStderr(listener: (line: string) => void, secrets?: string[]): () => void;
  /** Resolves when the process exits. */
  exited: Promise<number | null>;
  write(line: string): void;
  closeStdin(): void;
  /** Stops the CLI and its process group. See `terminate`. */
  kill(): void;
  /**
   * `false` lets the host exit while the CLI idles between turns; the exit hook then kills it. `true` keeps the host
   * running again. Used by live sessions.
   */
  hold(on: boolean): void;
}

/** How much stderr a streamed CLI keeps. Callers only show its end, and a live session can run for hours. */
export const STDERR_KEEP = 16_384;

/** The longest stderr line handed to `onStderr` listeners. A longer one, such as a progress bar redrawn with `\r`, arrives in pieces. */
export const STDERR_LINE_MAX = 65_536;

/**
 * The longest stdout line `spawnStream` waits for the end of. A CLI that prints data with no line break would grow the
 * buffer without bound, so past this the run fails and the process stops. 64 MiB is above any stream-json line seen
 * (a tool result with a large file in it), and well below what a host could not hold.
 */
export const MAX_STDOUT_LINE = 64 * 1024 * 1024;

/** One `onStderr` listener: its secrets, and the line it has not seen the end of yet. */
interface StderrListener {
  call(line: string): void;
  secrets: string[];
  /** One less than the longest secret: the part of an unfinished line that may hold the start of one. */
  hold: number;
  partial: string;
}

const stderrListener = (call: (line: string) => void, secrets: string[]): StderrListener => {
  const kept = secrets.filter(Boolean);
  const longest = Math.max(0, ...kept.map((x) => x.length));
  return { call, secrets: kept, hold: Math.min(Math.max(0, longest - 1), STDERR_LINE_MAX / 2), partial: "" };
};

/** Hands one whole stderr line to a listener: the secrets masked first, then cut into STDERR_LINE_MAX pieces. */
function stderrLine(l: StderrListener, line: string): void {
  const text = mask(line.endsWith("\r") ? line.slice(0, -1) : line, l.secrets) as string;
  for (let i = 0; i < text.length || i === 0; i += STDERR_LINE_MAX) l.call(text.slice(i, i + STDERR_LINE_MAX));
}

/**
 * Adds one stderr chunk for a listener. An unfinished line over STDERR_LINE_MAX goes out in part, with its secrets
 * masked. A secret that is not complete yet can only start in the last `hold` characters, so those stay back.
 */
function stderrData(l: StderrListener, chunk: string): void {
  const parts = (l.partial + chunk).split("\n");
  l.partial = parts.pop()!;
  for (const line of parts) stderrLine(l, line);
  while (l.partial.length > STDERR_LINE_MAX) {
    const masked = mask(l.partial, l.secrets) as string;
    if (masked.length <= STDERR_LINE_MAX) {
      l.partial = masked;
      break;
    }
    const cut = Math.min(STDERR_LINE_MAX, masked.length - l.hold);
    l.call(masked.slice(0, cut));
    l.partial = masked.slice(cut);
  }
}

/** Spawns a CLI and exposes stdout as an NDJSON stream. Aborting the signal stops it with `terminate`. */
export function spawnStream(
  file: string,
  args: string[],
  opts: ExecOptions & { closeStdin?: boolean } = {},
): Streamed {
  const { child, release } = start(file, args, opts);
  const channel = new Channel<unknown>();
  let buffer = "";
  let stderr = "";
  // Lines are split only while someone listens, so a run without a listener pays nothing. Each listener has its own
  // secrets, so each keeps its own unfinished line.
  const stderrListeners = new Set<StderrListener>();

  const flush = (line: string) => {
    const parsed = parseLine(line);
    if (parsed !== undefined) channel.push(parsed);
  };

  const maxLine = opts.maxLineChars ?? MAX_STDOUT_LINE;
  let overflowed = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (overflowed) return;
    buffer += chunk;
    let i: number;
    const tooLong = () => {
      overflowed = true;
      buffer = "";
      channel.fail(new FunnelError(`${basename(file)} printed a line of more than ${maxLine} characters. The run was stopped.`, "cli-failed"));
      terminate(child);
    };
    while ((i = buffer.indexOf("\n")) >= 0) {
      // A line over the cap is not parsed or emitted, whether or not its line break came in the same chunk.
      if (i > maxLine) return tooLong();
      flush(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
    }
    if (buffer.length > maxLine) tooLong();
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d: string) => {
    stderr = (stderr + d).slice(-STDERR_KEEP);
    for (const l of stderrListeners) stderrData(l, d);
  });

  const exited = new Promise<number | null>((resolve) => {
    child.on("error", (e) => {
      release();
      channel.fail(e);
      resolve(null);
    });
    child.on("close", (code) => {
      release();
      for (const l of stderrListeners) {
        if (l.partial) stderrLine(l, l.partial);
        l.partial = "";
      }
      if (!overflowed) flush(buffer);
      buffer = "";
      channel.end();
      resolve(code);
    });
  });

  if (opts.input !== undefined) child.stdin.write(opts.input);
  if (opts.closeStdin ?? opts.input !== undefined) child.stdin.end();

  return {
    child,
    lines: channel,
    stderr: () => stderr,
    onStderr: (listener, secrets = []) => {
      const entry = stderrListener(listener, secrets);
      stderrListeners.add(entry);
      return () => stderrListeners.delete(entry);
    },
    exited,
    write: (line) => child.stdin.write(line.endsWith("\n") ? line : line + "\n"),
    closeStdin: () => child.stdin.end(),
    kill: () => terminate(child),
    hold: (on) => {
      for (const handle of [child, child.stdin, child.stdout, child.stderr] as unknown as ({ ref?(): void; unref?(): void } | null)[]) {
        if (on) handle?.ref?.();
        else handle?.unref?.();
      }
    },
  };
}

/**
 * The first URL in a login prompt that a person should open. Loopback URLs are skipped: they are the CLI's own
 * callback server, which `codex login` prints before the sign-in link.
 */
export function firstUrl(text: string): string | undefined {
  for (const [match] of text.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)) {
    // A URL that ends a sentence keeps the sentence's full stop.
    const url = match.replace(/[.,;:!?]+$/, "");
    const host = URL.canParse(url) ? new URL(url).hostname : "";
    if (!/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(host)) return url;
  }
  return undefined;
}

export function parseVersion(text: string): string | undefined {
  return text.match(/\d+\.\d+\.\d+(?:[-.][\w.]+)?/)?.[0] ?? text.match(/\d{4}\.\d{2}\.\d{2}[-\w]*/)?.[0];
}

/** Compares dotted numeric versions. Returns <0, 0 or >0. Non-numeric suffixes are ignored. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = b.split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}
