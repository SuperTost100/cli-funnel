import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createFunnel } from "../src/funnel.js";
import { toRunInput } from "../src/messages.js";
import { claudeTurn, userContent } from "../src/providers/claude/index.js";
import { newClaudeTrack, parseClaudeMessage } from "../src/providers/claude/parser.js";
import { contextUse, Translator } from "../src/providers/codex/events.js";
import { apiErrorCode } from "../src/providers/http.js";
import type { FunnelEvent, RunInput, RunRequest } from "../src/types.js";
import { collect } from "./helpers.js";

// Recorded from Claude Code 2.1.356 on Haiku: `/compact` on a resumed session, a turn that shortened the conversation by
// itself, `/compact` with nothing to shorten, and a turn past the limit with automatic compaction off.
const lines = (name: string) => readFileSync(new URL(`./fixtures/claude/${name}.ndjson`, import.meta.url), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as unknown);

const claude = (extra: Partial<RunInput> = {}): RunInput => ({ selection: { provider: "claude", model: "m", cwd: "/tmp", access: "auto" }, prompt: "x", ...extra });

async function turn(name: string | unknown[], input: RunInput): Promise<FunnelEvent[]> {
  const proc = { write: () => undefined, exited: Promise.resolve(0), stderr: () => "", onStderr: () => () => undefined };
  const from = async function* () {
    yield* typeof name === "string" ? lines(name) : name;
  };
  const events: FunnelEvent[] = [];
  for await (const e of claudeTurn(proc as never, from(), input, {}, { finished: false }, newClaudeTrack())) events.push(e);
  return events;
}
const compactions = (events: FunnelEvent[]) => events.flatMap((e) => (e.type === "compaction" ? [e] : []));

describe("claude", () => {
  it("reports a compaction the run asked for, and ends as done", async () => {
    const events = await turn("compact", claude({ compact: true, sessionId: "s", prompt: "" }));
    expect(compactions(events)).toEqual([
      { type: "compaction", status: "started", trigger: "manual" },
      { type: "compaction", status: "done", trigger: "manual", tokensBefore: 5710, tokensAfter: 1104 },
    ]);
    expect(events.at(-1)).toMatchObject({ type: "done", text: "" });
    expect(userContent(claude({ compact: true }))).toBe("/compact");
    // Claude Code gives zeros here, though the summary took a model call.
    expect(events.some((e) => e.type === "usage")).toBe(false);
  });

  it("ends a compaction that was cut short as failed, before the run's last event", async () => {
    const failed = { type: "compaction", status: "failed", trigger: "auto" };
    const [start] = lines("compact");
    // The process stopped, as after a cancel.
    expect((await turn([start], claude())).at(-1)).toEqual(failed);
    const error = { type: "result", subtype: "error_during_execution", is_error: true, result: "Stopped" };
    expect((await turn([start, error], claude())).slice(-2)).toEqual([failed, expect.objectContaining({ type: "error" })]);
  });

  it("fails a run asked to shorten a conversation with nothing to shorten", async () => {
    const events = await turn("compact-nothing", claude({ compact: true, sessionId: "s", prompt: "" }));
    expect(events.at(-1)).toEqual({ type: "error", message: "Error: No messages to compact", code: "cli-failed" });
  });

  it("reports automatic compactions during a turn, and goes on after one that failed", async () => {
    const events = await turn("compact-auto", claude());
    const ends = compactions(events).filter((e) => e.status !== "started");
    expect(ends).toEqual([
      { type: "compaction", status: "failed", trigger: "auto", reason: "too_few_groups" },
      { type: "compaction", status: "done", trigger: "auto", tokensBefore: 50619, tokensAfter: 18559 },
      { type: "compaction", status: "done", trigger: "auto", tokensBefore: 52051, tokensAfter: 1451 },
      { type: "compaction", status: "done", trigger: "auto", tokensBefore: 26881, tokensAfter: 1535 },
    ]);
    expect(compactions(events)).toHaveLength(8);
    expect(events.at(-1)).toMatchObject({ type: "done", finishReason: "stop" });
  });

  it("reports the size of the conversation, not what the run spent, and the window once the result names it", async () => {
    const events = await turn("compact-auto", claude());
    const sizes = events.flatMap((e) => (e.type === "context" ? [e] : []));
    expect(sizes.map((e) => e.usedTokens)).toEqual([5238, 33406, 34870, 7099, 12928, 7191, 7191]);
    expect(sizes.map((e) => e.windowTokens)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, 1_000_000]);
    const r = await collect((async function* () { yield* events; })(), claude());
    expect(r.context).toEqual({ usedTokens: 7191, windowTokens: 1_000_000 });
    expect(r.usage!.totalTokens).toBeGreaterThan(90_000);
    expect(r.compactions).toHaveLength(4);
  });

  it("reads the last call of a turn with server tools, and leaves subagents out", () => {
    const delta = (usage: unknown, parent: string | null = null) => ({ type: "stream_event", parent_tool_use_id: parent, event: { type: "message_delta", usage } });
    const call = { input_tokens: 10, output_tokens: 5 };
    expect(parseClaudeMessage(delta({ input_tokens: 25, output_tokens: 8, iterations: [call, { input_tokens: 15, output_tokens: 3 }] }))).toEqual([{ type: "context", usedTokens: 18 }]);
    expect(parseClaudeMessage(delta(call, "toolu_1"))).toEqual([]);
  });

  it("gives a conversation that is too long its own error code", async () => {
    expect((await turn("context-full", claude())).at(-1)).toEqual({ type: "error", message: "Prompt is too long", code: "context-full" });
  });
});

// Written by hand from the types and the source of codex-cli 0.166.0: this account had no usage left for a recording.
describe("codex", () => {
  const usage = (last: object, total: object = { totalTokens: 900_000, inputTokens: 890_000, outputTokens: 10_000 }) => ["thread/tokenUsage/updated", { threadId: "t", tokenUsage: { last, total, modelContextWindow: 258_400 } }] as const;
  const call = usage({ totalTokens: 230_000, inputTokens: 229_000, outputTokens: 1000, cachedInputTokens: 0, reasoningOutputTokens: 0 });
  const estimate = usage({ totalTokens: 21_000, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0 });
  const item = (method: string) => [method, { threadId: "t", item: { type: "contextCompaction", id: "c" } }] as const;
  const end = (turn: object) => ["turn/completed", { threadId: "t", turn }] as const;
  const play = (rows: (readonly [string, object])[], trigger: "auto" | "manual" = "auto") => {
    const t = new Translator("t", "/tmp", {}, undefined, trigger);
    return rows.flatMap(([method, params]) => t.handle(method, params).events);
  };

  it("reports a compaction with the size before and after, and does not count the estimate as usage", () => {
    const events = play([call, item("item/started"), estimate, item("item/completed"), end({ status: "completed" })]);
    expect(events.map((e) => e.type)).toEqual(["usage", "context", "compaction", "context", "compaction", "done"]);
    expect(events[1]).toEqual({ type: "context", usedTokens: 230_000, windowTokens: 258_400 });
    expect(events[4]).toEqual({ type: "compaction", status: "done", trigger: "auto", tokensBefore: 230_000, tokensAfter: 21_000 });
  });

  it("keeps the usage of the run apart from the estimate that follows a compaction", () => {
    const totals = play([call, estimate, call]).flatMap((e) => (e.type === "usage" ? [e.usage.totalTokens] : []));
    expect(totals).toEqual([230_000, 460_000]);
  });

  it("ends a compaction that never completed as failed, before the error, with the code for a full window", () => {
    const failed = end({ status: "failed", error: { message: "Codex ran out of room in the model's context window.", codexErrorInfo: "contextWindowExceeded" } });
    const events = play([call, item("item/started"), failed]).slice(-2);
    expect(events).toEqual([
      { type: "compaction", status: "failed", trigger: "auto", tokensBefore: 230_000 },
      { type: "error", message: "Codex ran out of room in the model's context window.", code: "context-full" },
    ]);
  });

  it("fails a run that asked for a compaction Codex did not finish, and lets an ordinary turn go on", () => {
    const rows = [call, item("item/started"), end({ status: "completed" })];
    expect(play(rows, "manual").at(-1)).toMatchObject({ type: "error", code: "cli-failed" });
    expect(play(rows).at(-1)).toMatchObject({ type: "done", finishReason: "stop" });
    expect(play([item("item/started"), end({ status: "interrupted" })], "manual").at(-1)).toMatchObject({ type: "done", finishReason: "cancelled" });
  });

  it("reads a full window from the total, and leaves a subagent's compaction out", () => {
    expect(contextUse({ last: { totalTokens: 400 }, total: { totalTokens: 1000 }, modelContextWindow: 1000 })).toEqual({ usedTokens: 1000, windowTokens: 1000 });
    expect(contextUse({ last: { totalTokens: 400 }, total: { totalTokens: 900, inputTokens: 900 }, modelContextWindow: null })).toEqual({ usedTokens: 400 });
    expect(new Translator("t").handle("item/started", { threadId: "other", item: { type: "contextCompaction", id: "c" } }).events).toEqual([]);
  });

  it("keeps a subagent's compaction apart from the run's own when subagent tools are forwarded", () => {
    const t = new Translator("t", "/tmp", { tools: true });
    const all = [
      ["item/completed", { threadId: "t", item: { type: "subAgentActivity", id: "a", kind: "started", agentThreadId: "sub" } }],
      item("item/started"),
      ["item/started", { threadId: "sub", item: { type: "contextCompaction", id: "s" } }],
      ["item/completed", { threadId: "sub", item: { type: "contextCompaction", id: "s" } }],
      end({ status: "completed" }),
    ] as const;
    const events = all.flatMap(([method, params]) => t.handle(method, params).events);
    expect(compactions(events).map((e) => e.status)).toEqual(["started", "failed"]);
  });

  it("gives the size after a compaction that changed nothing, and none when Codex sent none", () => {
    const same = play([call, item("item/started"), call, item("item/completed")]);
    expect(compactions(same).at(-1)).toMatchObject({ tokensBefore: 230_000, tokensAfter: 230_000 });
    expect(compactions(play([call, item("item/started"), item("item/completed")])).at(-1)).not.toHaveProperty("tokensAfter");
  });
});

describe("the compact option", () => {
  const request = (extra: Partial<RunRequest>): RunRequest => ({ selection: { provider: "claude", model: "m", cwd: "/tmp", access: "auto" }, compact: true, ...extra });

  it("needs a session and takes no message", () => {
    expect(toRunInput(request({ sessionId: "s" }))).toMatchObject({ prompt: "", compact: true });
    expect(() => toRunInput(request({}))).toThrow(/sessionId/);
    expect(() => toRunInput(request({ sessionId: "s", prompt: "hello" }))).toThrow(/sends no message/);
    expect(() => toRunInput(request({ sessionId: "s", compact: "yes" as never }))).toThrow(/true or false/);
  });

  it("is refused by a provider that cannot do it", async () => {
    const f = createFunnel({ apiKeys: { anthropic: "k" }, allowUnlistedModels: true });
    await expect(f.run({ selection: { provider: "anthropic-api", model: "m" }, sessionId: "s", compact: true })).rejects.toMatchObject({ code: "unsupported" });
  });
});

it("knows a request that is too long from each vendor's error", () => {
  for (const body of [
    '{"error":{"message":"Your input exceeds the context window of this model.","code":"context_length_exceeded"}}',
    '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 212000 tokens > 200000 maximum"}}',
    "input length and `max_tokens` exceed context limit: 190000 + 32000 > 200000",
    "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).",
    '{"error":{"code":400,"type":"exceed_context_size_error"}}',
  ])
    expect(apiErrorCode(body)).toBe("context-full");
  expect(apiErrorCode('{"error":{"message":"Invalid schema"}}')).toBe("cli-failed");
});
