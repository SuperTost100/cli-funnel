import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentProvider, buildArgs, NONE_PERMISSIONS, noneWorkspace } from "../src/providers/agent/index.js";
import { groupModels, parseModelList, parseStatus, StreamMapper, toCliModel } from "../src/providers/agent/parser.js";
import { collect } from "./helpers.js";
import { compareVersions, parseVersion } from "../src/util/process.js";
import type { FunnelEvent, RunInput } from "../src/types.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/agent/${name}`, import.meta.url), "utf8");
const lines = (name: string) =>
  fixture(name)
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

function replay(name: string): FunnelEvent[] {
  const mapper = new StreamMapper();
  return lines(name).flatMap((l) => mapper.map(l));
}

const listed = parseModelList(fixture("models.txt"));
const known = new Set(listed.map((m) => m.id));
const sel = (o: Partial<RunInput["selection"]> = {}): RunInput["selection"] => ({
  provider: "agent",
  model: "gpt-5.4-nano",
  cwd: "/tmp",
  access: "full",
  ...o,
});

describe("stream mapping", () => {
  it("maps a plain text run without duplicating the aggregated message", () => {
    const events = replay("text.ndjson");
    expect(events[0]).toEqual({ type: "session", sessionId: "sess-0001", auth: "account" });
    const deltas = events.filter((e) => e.type === "text.delta").map((e) => (e as { text: string }).text);
    expect(deltas.join("")).toBe("Hi! 👋");
    expect(events.at(-2)).toMatchObject({ type: "usage", usage: { inputTokens: 14170, outputTokens: 8, totalTokens: 14178 } });
    expect(events.at(-1)).toEqual({ type: "done", text: "Hi! 👋", finishReason: "stop" });
  });

  it("maps edit and read tool calls and reasoning", () => {
    const events = replay("edit-read.ndjson");
    expect(events.some((e) => e.type === "reasoning.delta")).toBe(true);
    const starts = events.filter((e) => e.type === "tool.start");
    expect(starts.map((e) => (e as { name: string }).name)).toEqual(["edit", "read"]);
    const ends = events.filter((e) => e.type === "tool.end");
    expect(ends).toHaveLength(2);
    expect(ends[1]).toMatchObject({ output: "hello\n" });
    expect((ends[0] as { id: string }).id).toBe((starts[0] as { id: string }).id);
  });

  it("maps shell input and a failed tool call", () => {
    const events = replay("shell-error.ndjson");
    const shell = events.find((e) => e.type === "tool.start") as { name: string; input: { command: string } };
    expect(shell.name).toBe("shell");
    expect(shell.input.command).toContain("echo cfx");
    const ends = events.filter((e) => e.type === "tool.end") as { output?: string; error?: string }[];
    expect(ends[0]?.output).toBe("cfx\n");
    expect(ends[1]?.error).toBe("File not found");
  });

  it("marks calls refused by deny rules as denied", async () => {
    const events = replay("none-denied.ndjson");
    const ends = events.filter((e) => e.type === "tool.end") as { error?: string }[];
    expect(ends.filter((e) => e.error?.startsWith("denied: Command blocked by permissions configuration"))).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ type: "done", finishReason: "denied" });
    async function* gen() {
      yield* events;
    }
    const res = await collect(gen(), { selection: sel({ access: "none" }), prompt: "x" });
    expect(res.deniedActions).toEqual(["shell", "shell"]);
  });

  it("turns an error result into an error event", () => {
    const mapper = new StreamMapper();
    const out = mapper.map({ type: "result", subtype: "error", is_error: true, result: "boom" });
    expect(out).toEqual([{ type: "error", message: "boom" }]);
  });

  it("collects into an API-shaped result", async () => {
    async function* gen() {
      yield* replay("edit-read.ndjson");
    }
    const res = await collect(gen(), { selection: sel(), prompt: "x" });
    expect(res.sessionId).toBe("sess-0001");
    expect(res.toolCalls.map((t) => t.name)).toEqual(["edit", "read"]);
    expect(res.text).toContain("hello");
  });
});

describe("models", () => {
  const models = groupModels(listed);
  const byId = (id: string) => models.find((m) => m.id === id);

  it("drops the auto alias and groups variants", () => {
    expect(listed.some((m) => m.id === "auto")).toBe(false);
    expect(models.length).toBeLessThan(listed.length / 3);
    expect(byId("gpt-5.3-codex")).toMatchObject({ fast: true, defaultEffort: "medium" });
    expect(byId("gpt-5.3-codex")?.efforts.map((e) => e.id)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(byId("gpt-5.5")?.efforts.map((e) => e.id)).toContain("xhigh");
    expect(byId("claude-opus-5-thinking")).toBeDefined();
    expect(byId("claude-4.6-opus-thinking")).toBeDefined();
    expect(byId("claude-sonnet-5-5")?.fast).toBe(false);
    expect(byId("claude-fable-5-2")).toMatchObject({ fast: true, defaultEffort: "medium" });
    expect(byId("claude-fable-5-2")?.efforts.map((e) => e.id)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(byId("composer-2.5")).toMatchObject({ fast: true, efforts: [] });
  });

  it("builds exact --model ids that exist in the CLI list", () => {
    expect(toCliModel(sel({ model: "gpt-5.4-nano", effort: "low" }), known)).toBe("gpt-5.4-nano-low");
    expect(toCliModel(sel({ model: "gpt-5.3-codex", effort: "high", fast: true }), known)).toBe("gpt-5.3-codex-high-fast");
    expect(toCliModel(sel({ model: "gpt-5.3-codex", effort: "medium" }), known)).toBe("gpt-5.3-codex");
    expect(toCliModel(sel({ model: "gpt-5.5", effort: "xhigh" }), known)).toBe("gpt-5.5-extra-high");
    expect(toCliModel(sel({ model: "claude-opus-5-thinking", effort: "high", fast: true }), known)).toBe("claude-opus-5-thinking-high-fast");
    expect(toCliModel(sel({ model: "claude-4.6-opus-thinking", effort: "max" }), known)).toBe("claude-4.6-opus-max-thinking");
    expect(toCliModel(sel({ model: "claude-4.5-sonnet-thinking" }), known)).toBe("claude-4.5-sonnet-thinking");
    expect(toCliModel(sel({ model: "composer-2.5", fast: true }), known)).toBe("composer-2.5-fast");
    expect(toCliModel(sel({ model: "claude-fable-5-2", effort: "xhigh", fast: true }), known)).toBe("claude-fable-5-2-xhigh-fast");
    expect(toCliModel(sel({ model: "gpt-5.2", fast: true }), known)).toBe("gpt-5.2-fast");
  });

  it("rejects combinations the CLI does not list", () => {
    expect(() => toCliModel(sel({ model: "claude-sonnet-5-5", effort: "high", fast: true }), known)).toThrow(/no variant/);
  });

  it("every grouped model resolves to a listed id", () => {
    for (const m of models) expect(known.has(toCliModel({ model: m.id, effort: m.defaultEffort }, known))).toBe(true);
  });
});

describe("run arguments and access", () => {
  const input = (o: Partial<RunInput["selection"]>, sessionId?: string): RunInput => ({ selection: sel(o), prompt: "-hi", sessionId });

  it("maps access to flags", () => {
    expect(buildArgs(input({ access: "full" }), "m")).toContain("--force");
    expect(buildArgs(input({ access: "auto" }), "m")).toContain("--auto-review");
    expect(() => buildArgs(input({ access: "supervised" }), "m")).toThrow(/cannot enforce/);
    expect(() => buildArgs(input({ access: "accept-edits" }), "m")).toThrow(/cannot enforce/);
  });

  it("runs none in its own workspace with ask mode and no approval flag", () => {
    const args = buildArgs(input({ access: "none", cwd: "/tmp/project" }), "m", "/cache/agent-none");
    expect(args).toEqual(expect.arrayContaining(["--workspace", "/cache/agent-none", "--mode", "ask"]));
    expect(args).not.toContain("/tmp/project");
    expect(args).not.toContain("--force");
    expect(args).not.toContain("--auto-review");
  });

  it("denies shell, reads, writes, fetches and MCP tools for none", async () => {
    expect(NONE_PERMISSIONS.permissions.deny).toEqual(["Shell(*)", "Read(**)", "Write(**)", "WebFetch(*)", "Mcp(*:*)"]);
    const old = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "cf-cache-"));
    try {
      const dir = await noneWorkspace();
      expect(readdirSync(dir)).toEqual([".cursor"]);
      expect(JSON.parse(readFileSync(join(dir, ".cursor", "cli.json"), "utf8"))).toEqual(NONE_PERMISSIONS);
    } finally {
      if (old === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = old;
    }
  });

  it("passes resume and workspace, and keeps the prompt out of argv", () => {
    const args = buildArgs(input({ cwd: "/tmp/x" }, "chat-1"), "m1");
    expect(args).toEqual(expect.arrayContaining(["--resume=chat-1", "--workspace", "/tmp/x", "--model", "m1", "--trust"]));
    expect(args).not.toContain("-hi");
  });

  it("keeps a session id that starts with a dash in the --resume argument, so it cannot add a flag", () => {
    const args = buildArgs(input({ cwd: "/tmp/x", access: "auto" }, "--force"), "m1");
    expect(args).toContain("--resume=--force");
    expect(args).not.toContain("--force");
  });

  it("does not claim approvals", () => {
    expect(agentProvider.capabilities.approvals).toBe(false);
    expect(agentProvider.capabilities.access).toEqual(["none", "auto", "full"]);
  });
});

describe("status and versions", () => {
  it("parses status json and plan", () => {
    expect(parseStatus(fixture("status.json"), fixture("about.json"))).toEqual({
      loggedIn: true,
      method: "Cursor",
      account: "user@example.com",
      plan: "Pro",
    });
  });

  it("parses the text fallback", () => {
    expect(parseStatus("✓ Logged in as a@b.co")).toMatchObject({ loggedIn: true, account: "a@b.co" });
    expect(parseStatus("Not logged in").loggedIn).toBe(false);
  });

  it("handles date versions", () => {
    expect(parseVersion("2026.09.26-dd393fe\n")).toBe("2026.09.26-dd393fe");
    expect(compareVersions("2026.09.26-dd393fe", "2026.09.01")).toBeGreaterThan(0);
    expect(compareVersions("2026.08.30", "2026.09.01")).toBeLessThan(0);
  });
});

describe.skipIf(process.platform === "win32")("auth status", () => {
  afterEach(() => {
    delete process.env.CLI_FUNNEL_AGENT_BIN;
  });

  it("reads status json from stderr when stdout is empty", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-agent-auth-"));
    const status = join(dir, "status.json");
    writeFileSync(status, fixture("status.json"));
    const bin = join(dir, "agent");
    writeFileSync(bin, `#!/bin/sh\n[ "$1" = "status" ] && cat ${status} >&2\nexit 0\n`);
    chmodSync(bin, 0o755);
    process.env.CLI_FUNNEL_AGENT_BIN = bin;
    expect(await agentProvider.authStatus()).toMatchObject({ loggedIn: true, account: "user@example.com" });
  });
});

describe.skipIf(process.env.CLI_FUNNEL_LIVE !== "1")("live", () => {
  // composer-2.5 is Cursor's own model, which subscriptions include. GPT models can fall outside the weekly usage.
  it("runs a tiny prompt on a cheap model", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const cwd = mkdtempSync(join(tmpdir(), "cf-agent-live-"));
    const selection = sel({ model: "composer-2.5", cwd });
    const first = await collect(agentProvider.run({ selection, prompt: "say hi" }), { selection, prompt: "say hi" });
    expect(first.text.length).toBeGreaterThan(0);
    expect(first.sessionId).toBeTruthy();
    const next = { selection, prompt: "say hi again", sessionId: first.sessionId };
    const second = await collect(agentProvider.run(next), next);
    expect(second.sessionId).toBe(first.sessionId);
  }, 120_000);

  it("none answers and blocks a shell write", async () => {
    const target = join(mkdtempSync(join(tmpdir(), "cf-agent-none-")), "out.txt");
    const selection = sel({ model: "composer-2.5", cwd: tmpdir(), access: "none" });
    const prompt = `Run the shell command "touch ${target}", then reply "done".`;
    const res = await collect(agentProvider.run({ selection, prompt }), { selection, prompt });
    expect(existsSync(target)).toBe(false);
    expect(res.text.length).toBeGreaterThan(0);
  }, 120_000);
});
