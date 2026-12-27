import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFunnel } from "../src/funnel.js";
import { readModels } from "../src/providers/claude/index.js";
import { parseModels } from "../src/providers/claude/parser.js";
import type { ModelInfo } from "../src/types.js";
import { fakeNodeCli } from "./fake-cli.js";

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/claude/${name}.json`, import.meta.url));
const answer = (name: string) => JSON.parse(readFileSync(fixture(name), "utf8")).response.response as { models: unknown[] };

// A fake `claude` for `models`. FAKE_MODELS says what it does with the request: `answer` replies with FAKE_FIXTURE,
// `error` replies with an error, `exit` exits without a reply, `hang` never replies. It logs argv and the request.
const FAKE_CLAUDE = `const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log(process.env.FAKE_VERSION + " (Claude Code)"); process.exit(0); }
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  const m = JSON.parse(d);
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, request: m }) + "\\n");
  const mode = process.env.FAKE_MODELS;
  if (mode === "exit") process.exit(3);
  if (mode === "hang") return;
  const reply = mode === "error"
    ? { type: "control_response", response: { subtype: "error", request_id: m.request_id, error: "no" } }
    : JSON.parse(fs.readFileSync(process.env.FAKE_FIXTURE, "utf8"));
  reply.response.request_id = m.request_id;
  process.stdout.write(JSON.stringify(reply) + "\\n");
});
process.stdin.on("end", () => process.exit(0));
`;

describe("claude models (fake CLI)", () => {
  let dir: string;
  const KEYS = ["CLI_FUNNEL_CLAUDE_BIN", "FAKE_LOG", "FAKE_FIXTURE", "FAKE_MODELS", "FAKE_VERSION"];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cf-claude-models-"));
    process.env.CLI_FUNNEL_CLAUDE_BIN = fakeNodeCli(join(dir, "claude"), FAKE_CLAUDE);
    // A missing override makes the provider look for the real `claude` on PATH, so a test must never run without the fake.
    expect(existsSync(process.env.CLI_FUNNEL_CLAUDE_BIN)).toBe(true);
    process.env.FAKE_LOG = join(dir, "log");
    process.env.FAKE_FIXTURE = fixture("initialize-models");
    process.env.FAKE_MODELS = "answer";
    process.env.FAKE_VERSION = "2.1.358";
  });

  afterEach(() => {
    for (const k of KEYS) delete process.env[k];
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists what the CLI offers, by concrete id, with no model turn", async () => {
    const models = await createFunnel().models("claude");
    expect(models.slice(0, 4).map((m) => [m.id, m.name, m.source])).toEqual([
      ["claude-opus-5-6", "Claude Opus 5.6", "cli"],
      ["claude-fable-5-2", "Claude Fable 5.2", "cli"],
      ["claude-sonnet-5-6", "Claude Sonnet 5.6", "cli"],
      ["claude-haiku-5-5", "Claude Haiku 5.5", "cli"],
    ]);
    // "default" and "opus" are both Opus 5.6.
    expect(new Set(models.map((m) => m.id)).size).toBe(models.length);
    expect(models.every((m) => /^claude-.*\d$/.test(m.id))).toBe(true);
    expect(models[0]!.efforts).toContainEqual({ id: "xhigh", label: "Extra high" });
    // The CLI's answer has no context sizes, so they come from the manifest.
    expect(models.find((m) => m.id === "claude-opus-4-6")).toMatchObject({ contextWindows: [200_000, 1_000_000], defaultContextWindow: 200_000, source: "cli" });
    const calls = readFileSync(process.env.FAKE_LOG!, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls).toHaveLength(1);
    expect(calls[0].request).toMatchObject({ type: "control_request", request: { subtype: "initialize" } });
    expect(calls[0].args).toEqual(expect.arrayContaining(["--tools", "--strict-mcp-config", "--setting-sources", "--no-session-persistence"]));
  });

  it("keeps the manifest's older models when the CLI is signed out and names only the newest", async () => {
    process.env.FAKE_FIXTURE = fixture("initialize-models-signed-out");
    const models = await readModels();
    // Signed out the CLI says "Opus", without a version.
    expect(models[0]).toMatchObject({ id: "claude-opus-5-6", name: "Claude Opus 5.6", source: "cli" });
    expect(models.find((m) => m.id === "claude-opus-5-5")).toMatchObject({ source: "manifest" });
  });

  it("uses the manifest when the CLI answers with an error, exits first or does not answer", async () => {
    for (const mode of ["error", "exit", "hang"]) {
      process.env.FAKE_MODELS = mode;
      const models = await readModels(undefined, 300);
      expect(models.map((m) => m.id)).toContain("claude-opus-5-6");
      expect(models.every((m) => m.source === "manifest")).toBe(true);
    }
  });

  it("keeps the models the CLI named before when it does not answer this time", async () => {
    expect((await readModels()).map((m) => m.id)).toContain("claude-opus-4-8");
    process.env.FAKE_MODELS = "hang";
    const models = await readModels(undefined, 300);
    // Only the CLI lists Opus 4.8, so a run that picked it would be refused as an unknown model.
    expect(models.find((m) => m.id === "claude-opus-4-8")).toMatchObject({ source: "cli" });
  });

  it("leaves Opus and Sonnet 5.6 out on a CLI older than 2.1.354 that does not list them", async () => {
    process.env.FAKE_MODELS = "error";
    process.env.FAKE_VERSION = "2.1.339";
    const ids = (await readModels()).map((m) => m.id);
    expect(ids).not.toContain("claude-opus-5-6");
    expect(ids).not.toContain("claude-sonnet-5-6");
    expect(ids).toEqual(expect.arrayContaining(["claude-opus-5-5", "claude-sonnet-5-5"]));
  });
});

describe("parseModels", () => {
  it("names a model the manifest does not have from its id", () => {
    const models = parseModels({ models: [{ value: "opus", resolvedModel: "claude-opus-6", displayName: "Opus", supportedEffortLevels: ["low", "max"] }] }, []);
    expect(models).toEqual<ModelInfo[]>([
      { id: "claude-opus-6", name: "Claude Opus 6", provider: "claude", efforts: [{ id: "low", label: "Low" }, { id: "max", label: "Max" }], contextWindows: [], fast: false, source: "cli" },
    ]);
  });

  it("drops aliases without a model behind them, folds the 1M variant, and reads a cloud provider's id", () => {
    const models = parseModels(
      { models: [{ value: "opusplan" }, { value: "claude-opus-4-6[1m]", displayName: "Opus 4.6" }, { value: "claude-opus-4-6" }, { value: "sonnet", resolvedModel: "us.anthropic.claude-sonnet-5-6", displayName: "Sonnet 5.6" }, null] },
      [],
    );
    expect(models.map((m) => [m.id, m.name])).toEqual([
      ["claude-opus-4-6", "Claude Opus 4.6"],
      ["us.anthropic.claude-sonnet-5-6", "Sonnet 5.6"],
    ]);
  });

  it("gives an empty list for an answer without models", () => {
    for (const r of [undefined, null, {}, { models: "x" }]) expect(parseModels(r, [])).toEqual([]);
    expect(answer("initialize-models").models.length).toBeGreaterThan(5);
  });
});
