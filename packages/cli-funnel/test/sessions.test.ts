import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "../src/client/index.js";
import { createFunnel, type Funnel } from "../src/funnel.js";
import { StderrWarnings } from "../src/providers/claude/parser.js";
import { createHandler } from "../src/server/handler.js";
import { fingerprint, SessionPool, type SessionOptions } from "../src/sessions.js";
import type { FunnelEvent, Provider, RunInput } from "../src/types.js";
import { fakeNodeCli } from "./fake-cli.js";

// A fake `claude -p --input-format stream-json`: answers each user message with init and result, and keeps reading
// stdin until it closes. A prompt that starts with "slow" gets no answer. Each start is logged with its pid and args.
const FAKE_CLAUDE = `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.300 (Claude Code)"); process.exit(0); }
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, args }) + "\\n");
if (process.env.FAKE_STDERR) process.stderr.write(process.env.FAKE_STDERR);
const r = args.find((a) => a.startsWith("--resume="));
const sid = args.includes("--fork-session") ? "fork-" + process.pid : r ? r.slice("--resume=".length) : "sess-" + process.pid;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let n = 0;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.type === "control_response") {
      const answer = "approval:" + m.response.response.behavior + "#" + n;
      send({ type: "result", subtype: "success", is_error: false, result: answer, session_id: sid });
      continue;
    }
    if (m.type !== "user") continue;
    n++;
    const text = m.message.content;
    send({ type: "system", subtype: "init", session_id: sid, model: "m" });
    if (text.startsWith("slow")) continue;
    if (text.startsWith("ask")) {
      send({ type: "control_request", request_id: "r" + n, request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" }, tool_use_id: "t" + n } });
      continue;
    }
    const answer = text + "#" + n + "@" + process.pid;
    send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: answer } } });
    send({ type: "result", subtype: "success", is_error: false, result: answer, session_id: sid });
    if (process.env.FAKE_LATE_STDERR && n === 1) {
      // Written only once the test says turn one is over. Stdout and stderr are two pipes, so a line written right
      // after the result can reach the session before the result does, and then it belongs to turn one.
      const wait = setInterval(() => {
        if (!fs.existsSync(process.env.FAKE_LATE_GO)) return;
        clearInterval(wait);
        process.stderr.write(process.env.FAKE_LATE_STDERR);
      }, 10);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

// A fake `codex app-server`: one thread, turns answered at once, except prompts that start with "slow", which wait
// for turn/steer or turn/interrupt.
const FAKE_CODEX = `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli 0.160.0"); process.exit(0); }
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, args }) + "\\n");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let thread;
let n = 0;
let pending;
const complete = (turnId, text) => {
  send({ method: "item/agentMessage/delta", params: { threadId: thread, delta: text } });
  send({ method: "item/completed", params: { threadId: thread, item: { type: "agentMessage", text } } });
  send({ method: "turn/completed", params: { threadId: thread, turn: { id: turnId, status: "completed" } } });
};
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    const p = m.params || {};
    if (m.id === "ask" && pending) {
      complete(pending.turnId, "approval:" + m.result.decision);
      pending = undefined;
      continue;
    }
    fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, method: m.method, params: p }) + "\\n");
    switch (m.method) {
      case "initialize": send({ id: m.id, result: {} }); break;
      case "account/read": send({ id: m.id, result: { account: { type: "chatgpt" } } }); break;
      case "thread/start": thread = "thr-" + process.pid; send({ id: m.id, result: { thread: { id: thread }, model: p.model } }); break;
      case "thread/resume":
        if (p.threadId === "missing") { send({ id: m.id, error: { code: -32600, message: "no rollout found" } }); break; }
        thread = p.threadId; send({ id: m.id, result: { thread: { id: thread }, model: p.model } }); break;
      case "turn/start": {
        const turnId = "turn-" + ++n;
        send({ id: m.id, result: { turn: { id: turnId } } });
        send({ method: "turn/started", params: { threadId: thread, turn: { id: turnId } } });
        const text = p.input[p.input.length - 1].text;
        if (text.startsWith("slow") || text.startsWith("stuck")) pending = { turnId, text };
        else if (text.startsWith("ask")) {
          pending = { turnId, text };
          send({ id: "ask", method: "item/commandExecution/requestApproval", params: { threadId: thread, turnId, itemId: "i1", command: "ls", cwd: "/" } });
        }
        else complete(turnId, text + "#" + n + "@" + process.pid);
        break;
      }
      case "thread/compact/start": {
        const turnId = "turn-" + ++n;
        const size = (totalTokens) => send({ method: "thread/tokenUsage/updated", params: { threadId: thread, turnId, tokenUsage: { last: { totalTokens, inputTokens: 0, outputTokens: 0 }, total: { totalTokens: 1, inputTokens: 1 }, modelContextWindow: 200 } } });
        send({ id: m.id, result: {} });
        send({ method: "turn/started", params: { threadId: thread, turn: { id: turnId } } });
        send({ method: "item/started", params: { threadId: thread, item: { type: "contextCompaction", id: "c1" } } });
        size(30);
        send({ method: "item/completed", params: { threadId: thread, item: { type: "contextCompaction", id: "c1" } } });
        send({ method: "turn/completed", params: { threadId: thread, turn: { id: turnId, status: "completed" } } });
        break;
      }
      case "turn/steer":
        if (!pending || p.expectedTurnId !== pending.turnId) { send({ id: m.id, error: { code: -32600, message: "no active turn" } }); break; }
        send({ id: m.id, result: { turnId: pending.turnId } });
        complete(pending.turnId, pending.text + "+" + p.input[0].text);
        pending = undefined;
        break;
      case "turn/interrupt":
        // A prompt that starts with "stuck" ignores the interrupt, like a turn that never ends.
        if (pending && pending.text.startsWith("stuck")) break;
        send({ id: m.id, result: {} });
        send({ method: "turn/completed", params: { threadId: thread, turn: { id: p.turnId, status: "interrupted" } } });
        pending = undefined;
        break;
      case "thread/list":
        send({ id: m.id, result: { data: [{ id: "thr-a", name: null, preview: "hello", cwd: "/w", createdAt: 100, updatedAt: 200, forkedFromId: null }], nextCursor: "next-1" } });
        break;
      case "thread/fork":
        if (p.threadId === "missing") { send({ id: m.id, error: { code: -32600, message: "no rollout found" } }); break; }
        send({ id: m.id, result: { thread: { id: "fork-of-" + p.threadId } } });
        break;
      case "account/rateLimits/read":
        send({ id: m.id, result: { rateLimits: { planType: "plus", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1790000000 }, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1790500000 } } } });
        break;
      case "feedback/upload":
        send({ id: m.id, result: { threadId: p.threadId ?? "no-active-thread-x", promptHash: null } });
        break;
    }
  }
});
`;

function fake(name: string, body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "cf-sessions-"));
  return fakeNodeCli(join(dir, name), body);
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(check: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return check();
}

let log: string;
const entries = () =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { pid: number; args?: string[]; method?: string; params?: any })
    : [];
const spawns = () => entries().filter((e) => e.args);

let funnel: Funnel | undefined;
const make = (sessions?: SessionOptions) => {
  funnel = createFunnel({ allowUnlistedModels: true, sessions });
  return funnel;
};

beforeEach(() => {
  log = join(mkdtempSync(join(tmpdir(), "cf-log-")), "log");
  process.env.FAKE_LOG = log;
  process.env.CLI_FUNNEL_CLAUDE_BIN = fake("claude", FAKE_CLAUDE);
  // A missing override makes the provider look for the real `claude` on PATH, so a test must never run without the fake.
  expect(existsSync(process.env.CLI_FUNNEL_CLAUDE_BIN)).toBe(true);
  process.env.CLI_FUNNEL_CODEX_BIN = fake("codex", FAKE_CODEX);
});

afterEach(() => {
  funnel?.close();
  funnel = undefined;
  delete process.env.CLI_FUNNEL_CLAUDE_BIN;
  delete process.env.CLI_FUNNEL_CODEX_BIN;
  delete process.env.FAKE_LOG;
});

const claude = (prompt: string, extra: Partial<RunInput> = {}): RunInput => ({
  selection: { provider: "claude", model: "m", cwd: tmpdir(), access: "auto" },
  prompt,
  ...extra,
});
const codex = (prompt: string, extra: Partial<RunInput> = {}): RunInput => ({
  selection: { provider: "codex", model: "m", cwd: tmpdir(), access: "auto" },
  prompt,
  ...extra,
});

describe("sessions off (default)", () => {
  it("starts one process per turn, as before", async () => {
    const f = make();
    const a = await f.run(claude("one"));
    const b = await f.run(claude("two", { sessionId: a.sessionId }));
    expect(spawns()).toHaveLength(2);
    expect(spawns()[1]!.args!.some((a) => a.startsWith("--resume="))).toBe(true);
    expect(b.text).toMatch(/^two#1@/);
    expect(f.sessions()).toEqual([]);
    await expect(f.steer(a.sessionId!, "x")).rejects.toMatchObject({ code: "unsupported" });
  });
});

describe("claude live sessions", () => {
  it("runs the next turn on the same process", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(claude("one"));
    const b = await f.run(claude("two", { sessionId: a.sessionId }));
    expect(spawns()).toHaveLength(1);
    expect(b.text).toBe(`two#2@${spawns()[0]!.pid}`);
    expect(b.sessionId).toBe(a.sessionId);
    expect(f.sessions()).toMatchObject([{ provider: "claude", sessionId: a.sessionId, busy: false, steer: false }]);
  });

  it("starts an ephemeral session with --no-session-persistence and keeps it for the next turn", async () => {
    const f = make({ keepAlive: true });
    const options = { providerOptions: { claude: { ephemeral: true } } };
    const a = await f.run(claude("one", options));
    // A turn with the same options reuses the process, so it needs no resume.
    const b = await f.run(claude("two", { ...options, sessionId: a.sessionId }));
    expect(spawns()).toHaveLength(1);
    expect(spawns()[0]!.args).toContain("--no-session-persistence");
    expect(b.text).toBe(`two#2@${spawns()[0]!.pid}`);
  });

  it("reports the startup warnings on stderr in the first turn only", async () => {
    process.env.FAKE_STDERR = "Warning: startup notice\n  second line\n";
    try {
      const f = make({ keepAlive: true });
      const warnings = async (i: RunInput) => {
        const out: string[] = [];
        for await (const e of f.stream(i)) if (e.type === "warning") out.push(e.message);
        return out;
      };
      const first = await f.run(claude("one"));
      expect(first.warnings).toEqual(["startup notice second line"]);
      expect(await warnings(claude("two", { sessionId: first.sessionId }))).toEqual([]);
      expect(spawns()).toHaveLength(1);
    } finally {
      delete process.env.FAKE_STDERR;
    }
  });

  it("drops a warning that arrives between two turns instead of giving it to the next turn", async () => {
    process.env.FAKE_LATE_STDERR = "Warning: belongs to turn one\n";
    const go = join(mkdtempSync(join(tmpdir(), "cf-late-")), "go");
    process.env.FAKE_LATE_GO = go;
    const push = vi.spyOn(StderrWarnings.prototype, "push");
    try {
      const f = make({ keepAlive: true });
      const first = await f.run(claude("one"));
      expect(first.warnings ?? []).toEqual([]);
      // The fake writes the line now that turn one is over, and turn two starts only once the session has taken it in.
      writeFileSync(go, "1");
      await expect.poll(() => push.mock.calls.some(([line]) => String(line).includes("belongs to turn one")), { timeout: 10_000, interval: 20 }).toBe(true);
      const second = await f.run(claude("two", { sessionId: first.sessionId }));
      expect(second.warnings ?? []).toEqual([]);
      expect(spawns()).toHaveLength(1);
    } finally {
      delete process.env.FAKE_LATE_STDERR;
      delete process.env.FAKE_LATE_GO;
      push.mockRestore();
    }
  });

  it("passes a long system prompt through a file and removes it after the first turn", async () => {
    const f = make({ keepAlive: true });
    const system = "x".repeat(10_000);
    const a = await f.run(claude("one", { system }));
    await f.run(claude("two", { sessionId: a.sessionId, system }));
    expect(spawns()).toHaveLength(1);
    const args = spawns()[0]!.args!;
    const file = args[args.indexOf("--append-system-prompt-file") + 1]!;
    expect(file).toMatch(/system-prompt\.txt$/);
    expect(existsSync(file)).toBe(false);
  });

  it("keeps the process when the consumer stops at done", async () => {
    const f = make({ keepAlive: true });
    let sessionId: string | undefined;
    for await (const e of f.stream(claude("one"))) {
      if (e.type === "session") sessionId = e.sessionId;
      if (e.type === "done") break;
    }
    await f.run(claude("two", { sessionId }));
    expect(spawns()).toHaveLength(1);
  });

  it("starts a new process and resumes when the settings differ", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(claude("one"));
    const first = spawns()[0]!.pid;
    const b = await f.run(claude("two", { sessionId: a.sessionId, system: "Be brief." }));
    expect(spawns()).toHaveLength(2);
    const second = spawns()[1]!;
    expect(second.args).toEqual(expect.arrayContaining([`--resume=${a.sessionId!}`]));
    expect(b.text).toBe(`two#1@${second.pid}`);
    expect(await waitFor(() => !alive(first))).toBe(true);
    expect(f.sessions()).toHaveLength(1);
  });

  it("does not reuse a turn without a session id", async () => {
    const f = make({ keepAlive: true });
    await f.run(claude("one"));
    await f.run(claude("two"));
    expect(spawns()).toHaveLength(2);
    expect(f.sessions()).toHaveLength(2);
  });

  it("closes a session after idleMs", async () => {
    const f = make({ keepAlive: true, idleMs: 50 });
    await f.run(claude("one"));
    const pid = spawns()[0]!.pid;
    expect(f.sessions()).toHaveLength(1);
    expect(await waitFor(() => f.sessions().length === 0 && !alive(pid))).toBe(true);
  });

  it("closes the least recently used idle session over max", async () => {
    const f = make({ keepAlive: true, max: 1 });
    const a = await f.run(claude("one"));
    const b = await f.run(claude("two"));
    expect(f.sessions().map((s) => s.sessionId)).toEqual([b.sessionId]);
    expect(await waitFor(() => !alive(spawns()[0]!.pid))).toBe(true);
    // The closed one resumes in a new process.
    await f.run(claude("three", { sessionId: a.sessionId }));
    expect(spawns()).toHaveLength(3);
  });

  it("kills and drops the process when a turn is aborted", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(claude("one"));
    const pid = spawns()[0]!.pid;
    const controller = new AbortController();
    const events: FunnelEvent[] = [];
    for await (const e of f.stream(claude("slow", { sessionId: a.sessionId, signal: controller.signal }))) {
      events.push(e);
      if (e.type === "session") controller.abort();
    }
    expect(events.at(-1)).toMatchObject({ type: "done", finishReason: "cancelled" });
    expect(f.sessions()).toEqual([]);
    expect(await waitFor(() => !alive(pid))).toBe(true);
    const c = await f.run(claude("three", { sessionId: a.sessionId }));
    expect(spawns()).toHaveLength(2);
    expect(c.text).toMatch(/^three#1@/);
  });

  it("kills the process when the consumer leaves mid-turn", async () => {
    const f = make({ keepAlive: true });
    for await (const e of f.stream(claude("slow"))) if (e.type === "session") break;
    expect(f.sessions()).toEqual([]);
    expect(await waitFor(() => !alive(spawns()[0]!.pid))).toBe(true);
  });

  it("refuses steer with unsupported when the CLI does not report the message lifecycle", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(claude("one"));
    await expect(f.steer(a.sessionId!, "more")).rejects.toMatchObject({ code: "unsupported" });
  });

  it("closeSession and close stop the processes", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(claude("one"));
    await f.run(claude("two"));
    expect(f.closeSession(a.sessionId!)).toBe(true);
    expect(f.closeSession(a.sessionId!)).toBe(false);
    expect(f.sessions()).toHaveLength(1);
    f.close();
    expect(f.sessions()).toEqual([]);
    expect(await waitFor(() => spawns().every((s) => !alive(s.pid)))).toBe(true);
  });

  it("runs a second turn on a busy session in its own process", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(claude("one"));
    const controller = new AbortController();
    const slow = f.stream(claude("slow", { sessionId: a.sessionId, signal: controller.signal }));
    const it = slow[Symbol.asyncIterator]();
    await it.next();
    const b = await f.run(claude("two", { sessionId: a.sessionId }));
    expect(spawns()).toHaveLength(2);
    expect(b.text).toMatch(/^two#1@/);
    controller.abort();
    while (!(await it.next()).done) {
      /* drain */
    }
  });
});

describe("approvals on a live session", () => {
  it("asks the current turn's onApproval (claude)", async () => {
    const f = make({ keepAlive: true });
    const first: string[] = [];
    const a = await f.run(claude("one", { onApproval: (r) => (first.push(r.tool), "deny") }));
    const second: string[] = [];
    const b = await f.run(claude("ask", { sessionId: a.sessionId, onApproval: (r) => (second.push(r.tool), "allow") }));
    expect(spawns()).toHaveLength(1);
    expect(first).toEqual([]);
    expect(second).toEqual(["Bash"]);
    expect(b.text).toBe("approval:allow#2");
  });

  it("asks the current turn's onApproval (codex)", async () => {
    const f = make({ keepAlive: true });
    const sel = { provider: "codex", model: "m", cwd: tmpdir(), access: "supervised" } as const;
    const a = await f.run({ selection: sel, prompt: "one", onApproval: () => "allow" });
    const asked: string[] = [];
    const b = await f.run({ selection: sel, prompt: "ask", sessionId: a.sessionId, onApproval: (r) => (asked.push(r.tool), "deny") });
    expect(spawns()).toHaveLength(1);
    expect(asked).toEqual(["command"]);
    expect(b.text).toBe("approval:decline");
  });
});

describe("an onApproval that fails", () => {
  const throws = () => {
    throw new Error("handler broke");
  };
  const rejects = async () => {
    throw new Error("handler broke");
  };

  it.each([
    ["throws", false, throws],
    ["rejects", false, rejects],
    ["throws on a live session", true, throws],
  ] as const)("denies when the handler %s (claude)", async (_, keepAlive, onApproval) => {
    const f = make({ keepAlive });
    const r = await f.run(claude("ask", { selection: { provider: "claude", model: "m", cwd: tmpdir(), access: "supervised" }, onApproval }));
    expect(r.text).toBe("approval:deny#1");
  });

  it("denies when the handler throws (codex)", async () => {
    const f = make();
    const r = await f.run(codex("ask", { selection: { provider: "codex", model: "m", cwd: tmpdir(), access: "supervised" }, onApproval: throws }));
    expect(r.text).toBe("approval:decline");
  });
});

describe("codex live sessions", () => {
  it("runs the next turn on the same app-server and thread", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(codex("one"));
    const b = await f.run(codex("two", { sessionId: a.sessionId }));
    expect(spawns()).toHaveLength(1);
    expect(b.text).toBe(`two#2@${spawns()[0]!.pid}`);
    expect(b.sessionId).toBe(a.sessionId);
    const methods = entries().flatMap((e) => (e.method ? [e.method] : []));
    expect(methods.filter((m) => m === "thread/start")).toHaveLength(1);
    expect(methods.filter((m) => m === "turn/start")).toHaveLength(2);
    expect(f.sessions()).toMatchObject([{ provider: "codex", sessionId: a.sessionId, steer: true }]);
  });

  it("shortens the conversation with thread/compact/start on the same app-server", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(codex("one"));
    const { prompt: _, ...rest } = codex("", { sessionId: a.sessionId });
    const r = await f.run({ ...rest, compact: true });
    expect(r).toMatchObject({ text: "", finishReason: "stop", sessionId: a.sessionId, context: { usedTokens: 30, windowTokens: 200 } });
    expect(r.compactions).toEqual([{ status: "done", trigger: "manual", tokensAfter: 30 }]);
    // The next turn is an ordinary one, and knows the size from the turn before.
    const again = await f.run(codex("two", { sessionId: a.sessionId }));
    expect(again.text).toMatch(/^two#3@/);
    expect((await f.run({ ...rest, compact: true })).compactions).toEqual([{ status: "done", trigger: "manual", tokensBefore: 30, tokensAfter: 30 }]);
    expect(spawns()).toHaveLength(1);
  });

  it("takes no message while it shortens the conversation", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(codex("one"));
    const { prompt: _, ...rest } = codex("", { sessionId: a.sessionId });
    const s = f.stream({ ...rest, compact: true });
    const refused: unknown[] = [];
    for await (const e of s) if (e.type === "session") refused.push(await f.steer(a.sessionId!, "and more").catch((err: unknown) => err));
    expect(refused).toEqual([expect.objectContaining({ code: "invalid-selection", message: expect.stringContaining("being shortened") })]);
    expect(entries().some((e) => e.method === "turn/steer")).toBe(false);
  });

  it("steers a running turn with turn/steer", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(codex("one"));
    const s = f.stream(codex("slow", { sessionId: a.sessionId }));
    const done = (async () => {
      for await (const e of s) if (e.type === "session") await f.steer(a.sessionId!, "and more");
      return s.result;
    })();
    const r = await done;
    expect(r.text).toBe("slow+and more");
    const steer = entries().find((e) => e.method === "turn/steer")!;
    expect(steer.params).toMatchObject({ threadId: a.sessionId, expectedTurnId: "turn-2", input: [{ type: "text", text: "and more" }] });
    expect(f.sessions()).toHaveLength(1);
  });

  it("refuses steer when no turn runs", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(codex("one"));
    await expect(f.steer(a.sessionId!, "more")).rejects.toMatchObject({ code: "invalid-selection" });
    await expect(f.steer("nope", "more")).rejects.toMatchObject({ code: "invalid-selection" });
  });

  it("keeps the app-server after an abort that turn/interrupt ended cleanly", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(codex("one"));
    const pid = spawns()[0]!.pid;
    const controller = new AbortController();
    const r = f.stream(codex("slow", { sessionId: a.sessionId, signal: controller.signal }));
    for await (const e of r) if (e.type === "session") setTimeout(() => controller.abort(), 20);
    expect((await r.result).finishReason).toBe("cancelled");
    expect(entries().some((e) => e.method === "turn/interrupt")).toBe(true);
    expect(f.sessions()).toMatchObject([{ provider: "codex", sessionId: a.sessionId, busy: false }]);
    expect(alive(pid)).toBe(true);
    // The next turn runs on the same process and thread, with no second thread/resume.
    const c = await f.run(codex("three", { sessionId: a.sessionId }));
    expect(c.text).toBe(`three#3@${pid}`);
    expect(spawns()).toHaveLength(1);
    expect(entries().some((e) => e.method === "thread/resume")).toBe(false);
  });

  it("drops the app-server when the interrupt does not end the turn", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(codex("one"));
    const pid = spawns()[0]!.pid;
    const controller = new AbortController();
    const r = f.stream(codex("stuck", { sessionId: a.sessionId, signal: controller.signal }));
    for await (const e of r) if (e.type === "session") setTimeout(() => controller.abort(), 20);
    expect((await r.result).finishReason).toBe("cancelled");
    expect(f.sessions()).toEqual([]);
    expect(await waitFor(() => !alive(pid))).toBe(true);
    const c = await f.run(codex("three", { sessionId: a.sessionId }));
    expect(c.text).toMatch(/^three#1@/);
    expect(entries().some((e) => e.method === "thread/resume" && e.params.threadId === a.sessionId)).toBe(true);
  }, 20_000);

  it("drops the app-server when the abort comes before the turn has an id", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(codex("one"));
    const pid = spawns()[0]!.pid;
    const controller = new AbortController();
    controller.abort();
    const r = await f.run(codex("two", { sessionId: a.sessionId, signal: controller.signal }));
    expect(r.finishReason).toBe("cancelled");
    expect(f.sessions()).toEqual([]);
    expect(await waitFor(() => !alive(pid))).toBe(true);
  });

  it("drops an app-server whose thread failed to start", async () => {
    const f = make({ keepAlive: true });
    await expect(f.run(codex("one", { sessionId: "missing" }))).rejects.toThrow("no rollout found");
    expect(f.sessions()).toEqual([]);
    expect(await waitFor(() => !alive(spawns()[0]!.pid))).toBe(true);
  });

  it("starts a new app-server when the model differs", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(codex("one"));
    await f.run({ ...codex("two", { sessionId: a.sessionId }), selection: { provider: "codex", model: "other", cwd: tmpdir(), access: "auto" } });
    expect(spawns()).toHaveLength(2);
    expect(entries().find((e) => e.method === "thread/resume")?.params).toMatchObject({ threadId: a.sessionId, model: "other" });
  });
});

describe("fork on live sessions", () => {
  const fork = { providerOptions: { claude: { forkSession: true } } } as const;

  it("starts a new process for the fork and leaves the parent's process up", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(claude("one"));
    const parent = spawns()[0]!.pid;
    const b = await f.run(claude("two", { sessionId: a.sessionId, ...fork }));
    expect(b.sessionId).not.toBe(a.sessionId);
    expect(spawns()).toHaveLength(2);
    expect(spawns()[1]!.args).toEqual(expect.arrayContaining([`--resume=${a.sessionId!}`, "--fork-session"]));
    expect(alive(parent)).toBe(true);
    expect(f.sessions().map((s) => s.sessionId).sort()).toEqual([a.sessionId, b.sessionId].sort());
    // Each session goes on in its own process. The fork's process needs no --fork-session again.
    const c = await f.run(claude("three", { sessionId: a.sessionId }));
    const d = await f.run(claude("four", { sessionId: b.sessionId }));
    expect(spawns()).toHaveLength(2);
    expect(c.text).toBe(`three#2@${parent}`);
    expect(d.text).toBe(`four#2@${spawns()[1]!.pid}`);
  });

  it("forks again from the same parent", async () => {
    const f = make({ keepAlive: true });
    const a = await f.run(claude("one"));
    await f.run(claude("two", { sessionId: a.sessionId, ...fork }));
    await f.run(claude("three", { sessionId: a.sessionId, ...fork }));
    // The parent and two forks, each in its own process.
    expect(spawns()).toHaveLength(3);
    expect(f.sessions()).toHaveLength(3);
  });

  it("keeps forkSession out of the fingerprint", () => {
    expect(fingerprint(claude("a", { providerOptions: { claude: { forkSession: true } } }))).toBe(fingerprint(claude("a")));
    expect(fingerprint(claude("a", { providerOptions: { claude: { forkSession: true, maxBudgetUsd: 1 } } }))).toBe(
      fingerprint(claude("a", { providerOptions: { claude: { maxBudgetUsd: 1 } } })),
    );
  });
});

describe("codex threads, fork and rate limits", () => {
  it("lists saved threads", async () => {
    const f = make();
    const page = await f.listThreads("codex", { cwd: "/w", search: "hel", limit: 5, cursor: "c0" });
    expect(page).toEqual({
      threads: [{ provider: "codex", sessionId: "thr-a", title: "hello", cwd: "/w", createdAt: 100_000, updatedAt: 200_000 }],
      nextCursor: "next-1",
    });
    expect(entries().find((e) => e.method === "thread/list")!.params).toEqual({ cwd: "/w", searchTerm: "hel", limit: 5, cursor: "c0", sortKey: "updated_at" });
  });

  it("forks a saved thread and the fork resumes", async () => {
    const f = make({ keepAlive: true });
    const id = await f.forkSession("codex", "thr-a");
    expect(id).toBe("fork-of-thr-a");
    expect(entries().find((e) => e.method === "thread/fork")!.params).toMatchObject({ threadId: "thr-a" });
    const r = await f.run(codex("hi", { sessionId: id }));
    expect(r.sessionId).toBe(id);
    expect(entries().some((e) => e.method === "thread/resume" && e.params.threadId === id)).toBe(true);
  });

  it("reports a Codex failure as cli-failed", async () => {
    const f = make();
    await expect(f.forkSession("codex", "missing")).rejects.toMatchObject({ code: "cli-failed", message: expect.stringContaining("no rollout found") });
  });

  it("reads the usage windows and the limit that is reached", async () => {
    const f = make();
    const r = await f.rateLimits("codex");
    expect(r).toMatchObject({
      provider: "codex",
      plan: "plus",
      primary: { usedPercent: 100, windowMinutes: 300, resetsAt: new Date(1790000000 * 1000).toISOString() },
      secondary: { usedPercent: 10, windowMinutes: 10080 },
      limit: { kind: "rate", resetAt: new Date(1790000000 * 1000).toISOString() },
    });
  });

  it("stops the one-shot process after each call", async () => {
    const f = make();
    await f.listThreads("codex");
    await f.rateLimits("codex");
    expect(await waitFor(() => spawns().every((s) => !alive(s.pid)))).toBe(true);
  });

  it("sends a feedback report about a session", async () => {
    const f = make();
    const r = await f.sendFeedback("codex", { classification: "bad_result", sessionId: "thr-a", reason: " Wrong answer. ", includeLogs: true });
    expect(r).toEqual({ provider: "codex", sent: true, reportId: "thr-a" });
    expect(entries().find((e) => e.method === "feedback/upload")!.params).toEqual({ classification: "bad_result", reason: "Wrong answer.", threadId: "thr-a", includeLogs: true });
  });

  it("refuses an unknown classification before it starts Codex", async () => {
    const f = make();
    await expect(f.sendFeedback("codex", { classification: "spam" as never })).rejects.toMatchObject({ code: "invalid-selection" });
    expect(spawns()).toHaveLength(0);
  });

  it("hands back the manual channel where the CLI has no headless feedback, without starting it", async () => {
    const f = make();
    expect(f.feedbackSupport("codex")).toMatchObject({ provider: "codex", send: true });
    expect(f.feedbackSupport("claude")).toMatchObject({ provider: "claude", send: false, channel: { email: "usersafety@anthropic.com" } });
    const r = await f.sendFeedback("claude", { classification: "bad_result", sessionId: "s", includeLogs: true });
    expect(r).toEqual({ provider: "claude", sent: false, channel: f.feedbackSupport("claude").channel });
    expect(spawns()).toHaveLength(0);
    await expect(f.sendFeedback("claude", { classification: "nope" as never })).rejects.toMatchObject({ code: "invalid-selection" });
  });

  it("throws unsupported on providers that cannot", async () => {
    const f = make();
    await expect(f.listThreads("claude")).rejects.toMatchObject({ code: "unsupported" });
    await expect(f.rateLimits("agent")).rejects.toMatchObject({ code: "unsupported" });
    await expect(f.forkSession("claude", "x")).rejects.toMatchObject({ code: "unsupported", message: expect.stringContaining("forkSession") });
  });
});

describe("sessions over HTTP", () => {
  const client = () => {
    const handler = createHandler(funnel!, { fsRoots: [tmpdir()] });
    return { handler, client: createClient({ baseUrl: "http://x", fetch: (url, init) => handler(new Request(url as string, init)) }) };
  };

  it("lists, steers and closes live sessions", async () => {
    const f = make({ keepAlive: true });
    const { client: c } = client();
    expect(await c.sessions()).toEqual([]);
    const a = await f.run(codex("one"));
    expect(await c.sessions()).toMatchObject([{ provider: "codex", sessionId: a.sessionId, busy: false, steer: true }]);

    const s = f.stream(codex("slow", { sessionId: a.sessionId }));
    const done = (async () => {
      for await (const e of s) if (e.type === "session") expect(await c.steer(a.sessionId!, "and more", "codex")).toEqual({ ok: true });
      return s.result;
    })();
    expect((await done).text).toBe("slow+and more");

    expect(await c.closeSession(a.sessionId!, "codex")).toEqual({ ok: true });
    expect(await c.sessions()).toEqual([]);
    await expect(c.closeSession(a.sessionId!)).rejects.toThrow("Unknown session");
  });

  it("answers 400 for a bad steer and for a session that is not running a turn", async () => {
    const f = make({ keepAlive: true });
    const { handler, client: c } = client();
    const a = await f.run(codex("one"));
    expect((await handler(new Request(`http://x/sessions/${a.sessionId}/steer`, { method: "POST", body: "{}" }))).status).toBe(400);
    await expect(c.steer(a.sessionId!, "more")).rejects.toThrow("No turn is running");
    await expect(c.steer("nope", "more")).rejects.toThrow("No live session");
  });

  it("answers 409 when the funnel has no live sessions", async () => {
    make();
    const { handler, client: c } = client();
    await expect(c.sessions()).rejects.toThrow("Live sessions are off");
    for (const [method, path] of [["GET", "/sessions"], ["POST", "/sessions/x/steer"], ["DELETE", "/sessions/x"]] as const) {
      const res = await handler(new Request("http://x" + path, { method, body: method === "POST" ? JSON.stringify({ text: "t" }) : undefined }));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "unsupported" });
    }
  });

  it("sits behind the token", async () => {
    make({ keepAlive: true });
    const handler = createHandler(funnel!, { fsRoots: [tmpdir()], token: "secret" });
    for (const [method, path] of [["GET", "/sessions"], ["POST", "/sessions/x/steer"], ["DELETE", "/sessions/x"]] as const) {
      expect((await handler(new Request("http://x" + path, { method }))).status).toBe(401);
    }
    const ok = await handler(new Request("http://x/sessions", { headers: { authorization: "Bearer secret" } }));
    expect(ok.status).toBe(200);
  });

  it("refuses a foreign Host without a token", async () => {
    make({ keepAlive: true });
    const handler = createHandler(funnel!, { fsRoots: [tmpdir()] });
    const good = await handler(new Request("http://x/sessions", { headers: { host: "127.0.0.1:4747" } }));
    expect(good.status).toBe(200);
    for (const [method, path] of [["GET", "/sessions"], ["POST", "/sessions/x/steer"], ["DELETE", "/sessions/x"]] as const) {
      const res = await handler(new Request("http://x" + path, { method, headers: { host: "evil.example:4747" } }));
      expect(res.status).toBe(403);
    }
  });
});

describe("fingerprint", () => {
  it("ignores the prompt and changes with anything the process starts with", () => {
    const base = claude("a");
    expect(fingerprint(claude("b"))).toBe(fingerprint(base));
    expect(fingerprint(claude("b", { sessionId: "x" }))).toBe(fingerprint(base));
    expect(fingerprint(claude("a", { folderConfig: "load" }))).toBe(fingerprint(base));
    expect(fingerprint(claude("a", { env: { B: "1", A: "2" } }))).toBe(fingerprint(claude("a", { env: { A: "2", B: "1" } })));
    for (const other of [
      claude("a", { system: "s" }),
      claude("a", { responseSchema: { schema: { type: "object" } } }),
      claude("a", { env: { A: "1" } }),
      claude("a", { onApproval: () => "allow" }),
      { ...base, selection: { ...base.selection, effort: "high" } },
      { ...base, selection: { ...base.selection, access: "full" as const } },
      { ...base, selection: { ...base.selection, cwd: "/" } },
      claude("a", { providerOptions: { claude: { addDirs: ["/srv"] } } }),
      claude("a", { folderConfig: "ignore" }),
      claude("a", { folderConfig: "instructions" }),
    ]) {
      expect(fingerprint(other)).not.toBe(fingerprint(base));
    }
  });

  it("keys on the selected provider's options only", () => {
    const withOpts = claude("a", { providerOptions: { claude: { maxBudgetUsd: 1 } } });
    expect(fingerprint(claude("a", { providerOptions: { claude: { maxBudgetUsd: 2 } } }))).not.toBe(fingerprint(withOpts));
    expect(fingerprint(claude("a", { providerOptions: { codex: { webSearch: "live" } } }))).toBe(fingerprint(claude("a")));
  });
});

describe("the session pool", () => {
  it("keeps a running turn when another turn that opened its own process before either reported the session reports the same one", async () => {
    // Each live session reports "shared" when its gate opens, then ends only when its second gate opens or it is closed.
    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>((r) => (open = r));
      return { open, opened };
    };
    const made: { reported: ReturnType<typeof gate>; finish: ReturnType<typeof gate>; closed: boolean }[] = [];
    const provider = {
      id: "claude",
      run: async function* () {},
      openSession: async () => {
        const s = { reported: gate(), finish: gate(), closed: false };
        made.push(s);
        return {
          sessionId: "shared",
          get alive() {
            return !s.closed;
          },
          async *turn(): AsyncGenerator<FunnelEvent> {
            await s.reported.opened;
            yield { type: "session", sessionId: "shared" };
            await s.finish.opened;
            yield s.closed ? { type: "error", code: "cli-failed", message: "closed" } : { type: "done", text: "ok", finishReason: "stop" };
          },
          close() {
            s.closed = true;
            s.finish.open();
          },
        };
      },
    } as unknown as Provider;
    const pool = new SessionPool();
    const collect = async (it: AsyncIterable<FunnelEvent>) => {
      const out: FunnelEvent[] = [];
      for await (const e of it) out.push(e);
      return out;
    };
    // Both turns resume "shared" and open their processes before either reports it.
    const a = collect(pool.run(provider, claude("a", { sessionId: "shared" })));
    const b = collect(pool.run(provider, claude("b", { sessionId: "shared" })));
    await vi.waitFor(() => expect(made).toHaveLength(2));
    made[0]!.reported.open();
    await new Promise((r) => setTimeout(r, 10));
    made[1]!.reported.open();
    made[1]!.finish.open();
    expect((await b).at(-1)).toMatchObject({ type: "done" });
    // The first turn is still running: reporting the same session must not have closed its process.
    expect(made[0]!.closed).toBe(false);
    // The session id now finds the second turn's process, the one that answered last.
    expect(pool.list()).toHaveLength(1);
    made[0]!.finish.open();
    expect((await a).at(-1)).toMatchObject({ type: "done" });
    // No session id reaches the first process any more, so it closes when its turn ends instead of waiting idle.
    expect(made[0]!.closed).toBe(true);
    expect(made[1]!.closed).toBe(false);
    pool.closeAll();
  });

  it("stops every running turn of a session when it is closed, also one that a later turn displaced", async () => {
    let made = 0;
    const closed: boolean[] = [];
    const provider = {
      id: "claude",
      run: async function* () {},
      openSession: async () => {
        const i = made++;
        closed[i] = false;
        let finish!: () => void;
        const finished = new Promise<void>((r) => (finish = r));
        return {
          sessionId: "shared",
          get alive() {
            return !closed[i];
          },
          async *turn(): AsyncGenerator<FunnelEvent> {
            yield { type: "session", sessionId: "shared" };
            await finished;
            yield { type: "error", code: "cli-failed", message: "closed" };
          },
          close() {
            closed[i] = true;
            finish();
          },
        };
      },
    } as unknown as Provider;
    const pool = new SessionPool();
    const drain = async (it: AsyncIterable<FunnelEvent>) => {
      for await (const _ of it);
    };
    const a = drain(pool.run(provider, claude("a", { sessionId: "shared" })));
    await vi.waitFor(() => expect(made).toBe(1));
    const b = drain(pool.run(provider, claude("b")));
    await vi.waitFor(() => expect(made).toBe(2));
    await new Promise((r) => setTimeout(r, 10));
    expect(pool.list()).toMatchObject([{ sessionId: "shared", busy: true }]);
    expect(pool.close("shared")).toBe(true);
    expect(closed).toEqual([true, true]);
    await Promise.all([a, b]);
    expect(pool.close("shared")).toBe(false);
  });

  // A fake whose sessions each report "shared" when their `report` gate opens (or at once), then run until their
  // `finish` gate opens or they are closed. A closed one can report the session again while its turn drains.
  const pooled = (id: string, opts: { holdReport?: boolean; reportOnClose?: boolean; reportAgain?: boolean } = {}) => {
    const made: { report: () => void; finish: () => void; closed: boolean }[] = [];
    const provider = {
      id,
      run: async function* () {},
      openSession: async () => {
        let report!: () => void, finish!: () => void;
        const reported = new Promise<void>((r) => (report = r));
        const finished = new Promise<void>((r) => (finish = r));
        const s = { report, finish, closed: false };
        made.push(s);
        return {
          sessionId: "shared",
          get alive() {
            return !s.closed;
          },
          async *turn(): AsyncGenerator<FunnelEvent> {
            if (opts.holdReport) await reported;
            yield { type: "session", sessionId: "shared" };
            await finished;
            if ((s.closed && opts.reportOnClose) || opts.reportAgain) yield { type: "session", sessionId: "shared" };
            yield s.closed ? { type: "error", code: "cli-failed", message: "closed" } : { type: "done", text: "ok", finishReason: "stop" };
          },
          close() {
            s.closed = true;
            s.finish();
          },
        };
      },
    } as unknown as Provider;
    return { provider, made };
  };
  const drain = async (it: AsyncIterable<FunnelEvent>) => {
    for await (const _ of it);
  };
  const tick = () => new Promise((r) => setTimeout(r, 10));

  it("closes a displaced turn by its session id after the turn that displaced it is gone", async () => {
    const { provider, made } = pooled("claude");
    // One slot: the second process is evicted as soon as its turn ends, while the first turn still runs.
    const pool = new SessionPool({ max: 1 });
    const a = drain(pool.run(provider, claude("a", { sessionId: "shared" })));
    await vi.waitFor(() => expect(made).toHaveLength(1));
    await tick();
    const b = drain(pool.run(provider, claude("b")));
    await vi.waitFor(() => expect(made).toHaveLength(2));
    await tick();
    made[1]!.finish();
    await b;
    expect(made[1]!.closed).toBe(true);
    expect(made[0]!.closed).toBe(false);
    expect(pool.close("shared")).toBe(true);
    expect(made[0]!.closed).toBe(true);
    await a;
  });

  it("does not close a turn that has not reported its session yet, nor one of another provider", async () => {
    const codex = pooled("codex", { holdReport: true });
    const other = pooled("claude");
    const pool = new SessionPool();
    const input = claude("a", { sessionId: "shared" });
    const a = drain(pool.run(codex.provider, { ...input, selection: { ...input.selection, provider: "codex" } }));
    const b = drain(pool.run(other.provider, claude("b", { sessionId: "shared" })));
    await vi.waitFor(() => expect(pool.list()).toMatchObject([{ provider: "claude", busy: true }]));
    expect(codex.made).toHaveLength(1);
    // The codex turn has not reported "shared" yet, so it is no turn of that session yet.
    expect(pool.close("shared", "codex")).toBe(false);
    expect(pool.close("shared")).toBe(true);
    expect([codex.made[0]!.closed, other.made[0]!.closed]).toEqual([false, true]);
    codex.made[0]!.report();
    codex.made[0]!.finish();
    await Promise.all([a, b]);
  });

  it("does not let a displaced turn take its session id back by reporting it again", async () => {
    const { provider, made } = pooled("claude", { reportAgain: true });
    const pool = new SessionPool();
    const a = drain(pool.run(provider, claude("a", { sessionId: "shared" })));
    await vi.waitFor(() => expect(made).toHaveLength(1));
    await tick();
    const b = drain(pool.run(provider, claude("b")));
    await vi.waitFor(() => expect(made).toHaveLength(2));
    await tick();
    made[1]!.finish();
    await b;
    // The displaced first turn reports "shared" again as it ends. The idle second process keeps the session.
    made[0]!.finish();
    await a;
    expect(made.map((m) => m.closed)).toEqual([true, false]);
    expect(pool.list()).toMatchObject([{ sessionId: "shared", busy: false }]);
    pool.closeAll();
  });

  it("does not let a closed process take its session id back", async () => {
    const { provider, made } = pooled("claude", { reportOnClose: true });
    const pool = new SessionPool();
    // Whether close found something when the closed first turn reported "shared" again, while it was draining.
    let foundWhileDraining: boolean | undefined;
    const a = (async () => {
      let reports = 0;
      for await (const e of pool.run(provider, claude("a", { sessionId: "shared" }))) {
        if (e.type === "session" && ++reports === 2) foundWhileDraining = pool.close("shared", "claude");
      }
    })();
    await vi.waitFor(() => expect(made).toHaveLength(1));
    await tick();
    const b = drain(pool.run(provider, claude("b")));
    await vi.waitFor(() => expect(made).toHaveLength(2));
    await tick();
    made[1]!.finish();
    await b;
    // Closes the idle second process and the displaced first turn.
    expect(pool.close("shared")).toBe(true);
    await a;
    expect(made.map((m) => m.closed)).toEqual([true, true]);
    expect(foundWhileDraining).toBe(false);
  });
});
