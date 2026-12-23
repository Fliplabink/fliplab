import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HttpStatusError, InferError, TurnRefusedError, type ChatRequest } from "@infer/sdk";
import { afterAll, describe, expect, it } from "vitest";
import { childEnv, codexConfig, makeCodexHome } from "../src/child.js";
import { checkEndpoint, clean, nestedLimits, parseAmount, showAmount } from "../src/format.js";
import { createKeystore, openKeystore } from "../src/keystore.js";
import { ChannelLocks } from "../src/locks.js";
import { Payer, type PaidChannel } from "../src/payer.js";
import { runCli } from "../src/program.js";
import { fromAnthropic, fromChat, fromResponses, toolInput } from "../src/translate.js";

const dir = mkdtempSync(path.join(tmpdir(), "cli-unit-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const T = 10n ** 18n;
const capture = (env: NodeJS.ProcessEnv = {}) => {
  const lines: string[] = [], errors: string[] = [];
  return { lines, errors, io: { env: { INFER_HOME: path.join(dir, "home"), ...env }, out: (l: string) => void lines.push(l), err: (l: string) => void errors.push(l), ask: async () => null, askHidden: async () => null } };
};

describe("amounts and limits", () => {
  it("accepts only nested limits", () => {
    expect(nestedLimits({ topUp: "1", maxChannel: "2.5", budget: "10" })).toEqual({ topUp: T, maxChannel: (5n * T) / 2n, budget: 10n * T });
    expect(nestedLimits({ topUp: "3", maxChannel: "3", budget: "3" }).budget).toBe(3n * T);
    expect(() => nestedLimits({ topUp: "3", maxChannel: "2", budget: "10" })).toThrow("--top-up must not be larger than --max-channel");
    expect(() => nestedLimits({ topUp: "1", maxChannel: "11", budget: "10" })).toThrow("--max-channel must not be larger than --budget");
    for (const bad of ["0", "-1", "1e3", "abc", "", "1.0000000000000000001", "0x10"]) expect(() => parseAmount(bad), bad).toThrow();
  });
  it("formats and cleans", () => {
    expect(showAmount(1_500_000n * 10n ** 12n)).toBe("1.5");
    expect(showAmount(1n)).toBe("<0.000001");
    expect(clean("a\u001b[31mb\u202e")).toBe("a[31mb");
  });
  it("needs https except on this machine", () => {
    expect(checkEndpoint("https://m.example/")).toBe("https://m.example");
    expect(checkEndpoint("http://127.0.0.1:1/x")).toBe("http://127.0.0.1:1/x");
    for (const bad of ["http://m.example", "ftp://m.example", "https://u:p@m.example", "nope"]) expect(() => checkEndpoint(bad)).toThrow();
  });
  it("refuses wrong launch flags before loading a key", async () => {
    const c = capture();
    expect(await runCli(["launch", "claude", "--model", "m", "--budget", "1", "--max-channel", "2", "--top-up", "1"], c.io)).toBe(1);
    expect(c.errors.join()).toContain("--max-channel must not be larger than --budget");
    expect(await runCli(["launch", "claude", "--model", "m"], capture().io)).toBe(1);
    const help = capture();
    expect(await runCli(["launch", "codex", "--help"], help.io)).toBe(0);
    expect(help.lines.join().replace(/\s+/g, " ")).toContain("Open-weight models are smaller than the top closed models. Answers may be simpler");
  });
});

describe("keystore", () => {
  it("is encrypted, owner-only and never replaced", async () => {
    const file = path.join(dir, "wallet.json");
    const c = capture({ INFER_KEYSTORE_PASSWORD: "correct horse" });
    expect(await runCli(["keys", "generate", "--out", file], c.io)).toBe(0);
    const before = readFileSync(file, "utf8");
    const account = await openKeystore(file, "correct horse");
    expect(c.lines[0]).toContain(account.address);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await expect(openKeystore(file, "wrong password")).rejects.toThrow("Wrong password");
    expect(await runCli(["keys", "generate", "--out", file], c.io)).toBe(1);
    expect(c.errors.join()).toContain("already exists");
    expect(readFileSync(file, "utf8")).toBe(before);
    await expect(createKeystore(path.join(dir, "x.json"), "short")).rejects.toThrow("8 characters");
  });
  it("exchanges files with another implementation of the format", async () => {
    const run = (...a: string[]) => execFileSync("cast", ["wallet", ...a], { encoding: "utf8", env: { ...process.env, FOUNDRY_OFFLINE: "true" } }).trim();
    const ours = path.join(dir, "ours.json");
    const address = await createKeystore(ours, "correct horse");
    expect(run("address", "--keystore", ours, "--password", "correct horse")).toBe(address);
    const text = run("new", dir, "--unsafe-password", "another pass", "--json");
    const made = (JSON.parse(text) as { address: string; path: string }[])[0]!;
    expect((await openKeystore(made.path, "another pass")).address.toLowerCase()).toBe(made.address.toLowerCase());
  });
});

it("locks a channel against other live processes only", () => {
  const locks = new ChannelLocks(path.join(dir, "locks"));
  const id = `0x${"ab".repeat(32)}` as const;
  expect(locks.take(id)).toBe(true);
  expect(locks.holder(id)).toBe(process.pid);
  writeFileSync(path.join(dir, "locks", `${id}.lock`), "1");
  expect(locks.take(id)).toBe(false);
  writeFileSync(path.join(dir, "locks", `${id}.lock`), "999999999");
  expect(locks.take(id)).toBe(true);
});

describe("child environment", () => {
  it("overrides only what is needed and leaves the parent alone", async () => {
    const parent = { PATH: "/bin", HOME: "/home/x", ANTHROPIC_API_KEY: "real", CLAUDE_CODE_USE_BEDROCK: "1", OPENAI_API_KEY: "real", INFER_KEYSTORE_PASSWORD: "secret", NO_PROXY: "a.example" };
    const copy = { ...parent };
    const env = childEnv(parent, { proxyUrl: "http://127.0.0.1:9", token: "tok", modelId: "m", codexHome: "/tmp/h" });
    expect(parent).toEqual(copy);
    expect(env).toMatchObject({ PATH: "/bin", HOME: "/home/x", ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_AUTH_TOKEN: "tok", OPENAI_BASE_URL: "http://127.0.0.1:9/v1", OPENAI_API_KEY: "tok", CODEX_HOME: "/tmp/h", NO_PROXY: "a.example,127.0.0.1,localhost" });
    for (const k of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "INFER_KEYSTORE_PASSWORD"]) expect(env).not.toHaveProperty(k);
    expect(JSON.stringify(env)).not.toContain("secret");
    const home = await makeCodexHome(codexConfig({ proxyUrl: "http://127.0.0.1:9", modelId: 'a"b' }));
    expect(statSync(home.dir).mode & 0o777).toBe(0o700);
    const toml = readFileSync(path.join(home.dir, "config.toml"), "utf8");
    expect(toml).toContain('model = "a\\"b"');
    expect(toml).toContain('wire_api = "responses"');
    await home.remove();
    expect(() => statSync(home.dir)).toThrow();
  });
});

describe("request translation", () => {
  it("maps Anthropic messages with tools", () => {
    const r = fromAnthropic({
      model: "any", max_tokens: 50, stream: true, system: [{ type: "text", text: "S1", cache_control: { type: "ephemeral" } }, { type: "text", text: "S2" }], stop_sequences: ["X"], thinking: { type: "adaptive" },
      tools: [{ name: "read", description: "Reads", input_schema: { type: "object", properties: { p: { type: "string" } } } }, { type: "web_search_20250305", name: "web_search" }], tool_choice: { type: "any" },
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "s" }, { type: "text", text: "ok" }, { type: "tool_use", id: "c1", name: "read", input: { p: "a" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "data" }] }, { type: "tool_result", tool_use_id: "c2", is_error: true, content: "no" }, { type: "text", text: "go on" }] },
      ],
    });
    expect(r).toEqual({
      max_tokens: 50, stream: true, stop: ["X"], tool_choice: "required", tools: [{ type: "function", function: { name: "read", description: "Reads", parameters: { type: "object", properties: { p: { type: "string" } } } } }],
      messages: [
        { role: "system", content: "S1\nS2" }, { role: "user", content: "hi" },
        { role: "assistant", content: "ok", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"p":"a"}' } }] },
        { role: "tool", tool_call_id: "c1", content: "data" }, { role: "tool", tool_call_id: "c2", content: "[tool error] no" }, { role: "user", content: "go on" },
      ],
    });
    expect(() => fromAnthropic({ messages: [{ role: "user", content: [{ type: "image", source: {} }] }] })).toThrow("reads text only");
  });
  it("maps responses input items, custom tools and reasoning", () => {
    const { chat, custom } = fromResponses({
      model: "any", instructions: "I", stream: true, max_output_tokens: 9, tools: [{ type: "function", name: "shell", parameters: { type: "object" } }, { type: "custom", name: "apply_patch", description: "P" }, { type: "web_search" }], tool_choice: "auto",
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "D" }] }, { role: "user", content: [{ type: "input_text", text: "U" }] }, { type: "reasoning", summary: [] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "A" }] }, { type: "function_call", call_id: "1", name: "shell", arguments: "{}" }, { type: "custom_tool_call", call_id: "2", name: "apply_patch", input: "raw" },
        { type: "function_call_output", call_id: "1", output: "o1" }, { type: "custom_tool_call_output", call_id: "2", output: [{ type: "input_text", text: "o2" }] },
      ],
    });
    expect([...custom]).toEqual(["apply_patch"]);
    expect(chat.messages).toEqual([
      { role: "system", content: "I" }, { role: "system", content: "D" }, { role: "user", content: "U" },
      { role: "assistant", content: "A", tool_calls: [{ id: "1", type: "function", function: { name: "shell", arguments: "{}" } }, { id: "2", type: "function", function: { name: "apply_patch", arguments: '{"input":"raw"}' } }] },
      { role: "tool", tool_call_id: "1", content: "o1" }, { role: "tool", tool_call_id: "2", content: "o2" },
    ]);
    expect(chat.tools).toHaveLength(2);
    expect(() => fromResponses({ input: "x", previous_response_id: "r" })).toThrow("full input");
  });
  it("accepts plain chat requests and refuses what cannot work", () => {
    expect(fromChat({ messages: [{ role: "developer", content: [{ type: "text", text: "a" }] }], max_completion_tokens: 5 })).toEqual({ messages: [{ role: "system", content: "a" }], max_tokens: 5, stream: false });
    expect(() => fromChat({ messages: [{ role: "user", content: [{ type: "image_url" }] }] })).toThrow();
    expect(() => fromChat({ messages: [{ role: "user", content: "x" }], n: 2 })).toThrow("one choice");
    expect(toolInput("{broken")).toEqual({ invalid_arguments: "{broken" });
  });
});

/** Channel with a price of 1 per output token and no input price; settles at once. */
function fakeChannels(over: { turn?: (n: number) => void } = {}) {
  const made: { deposit: bigint; spent: bigint; closed: boolean; asked: number[] }[] = [];
  let calls = 0;
  const open = async (deposit: bigint): Promise<PaidChannel> => {
    const c = { deposit, spent: 0n, closed: false, asked: [] as number[] };
    made.push(c);
    return {
      id: `0x${String(made.length).padStart(64, "0")}`, get deposit() { return c.deposit; }, get spent() { return c.spent; }, get available() { return c.deposit - c.spent; }, info: { expiry: Date.now() / 1000 + 9999 },
      estimateCost: (r: ChatRequest) => BigInt(r.max_tokens!), topUp: async (a: bigint) => void (c.deposit += a),
      turn: async (r: ChatRequest) => {
        over.turn?.(calls++);
        c.asked.push(r.max_tokens!);
        c.spent += BigInt(r.max_tokens!);
        return { content: "x", toolCalls: [] };
      },
      close: async () => ((c.closed = true), { status: "Settled", paid: c.spent, tx: null, result: null, cooperative: true, note: null, closingUntil: null }),
    } as unknown as PaidChannel;
  };
  return { made, open };
}
const ask = (max_tokens: number): ChatRequest => ({ messages: [{ role: "user", content: "x" }], max_tokens });
describe("payer", () => {
  it("tops up in steps, rotates full channels and never passes the budget", async () => {
    const f = fakeChannels();
    const p = new Payer({ limits: { topUp: 100n, maxChannel: 300n, budget: 500n }, open: f.open, log: () => undefined });
    await p.start();
    expect(f.made[0]!.deposit).toBe(100n);
    await p.turn(ask(250));
    expect(f.made[0]!.deposit).toBe(300n);
    await p.turn(ask(150)); // 50 left in a full channel: settle it (250 paid) and open another
    expect(f.made[0]!.closed).toBe(true);
    expect(f.made[1]).toMatchObject({ deposit: 200n, spent: 150n });
    await p.turn(ask(400)); // only 100 of the budget are left: the answer is shortened
    expect(f.made.at(-1)!.asked.at(-1)).toBe(100);
    expect(p.committed).toBe(500n);
    await expect(p.turn(ask(100))).rejects.toMatchObject({ code: "budget_reached" });
    expect((await p.closeAll()).reduce((s, c) => s + c.paid, 0n)).toBe(500n);
    await expect(p.turn(ask(1))).rejects.toMatchObject({ code: "stopped" });
  });
  it("replaces a channel that is about to expire by the time of the chain", async () => {
    const f = fakeChannels();
    let chain = Date.now() / 1000;
    const p = new Payer({ limits: { topUp: 100n, maxChannel: 300n, budget: 500n }, open: f.open, log: () => undefined, now: () => chain });
    await p.turn(ask(10));
    await p.turn(ask(10));
    expect(f.made).toHaveLength(1);
    chain += 9990;
    await p.turn(ask(10));
    expect(f.made.map((c) => c.closed)).toEqual([true, false]);
  });
  it("runs concurrent turns one by one and respects the context length", async () => {
    const f = fakeChannels();
    const p = new Payer({ limits: { topUp: 1000n, maxChannel: 9000n, budget: 9000n }, open: f.open, log: () => undefined, contextLength: 100 });
    await Promise.all([p.turn(ask(5000)), p.turn(ask(20))]);
    expect(f.made).toHaveLength(1);
    expect(f.made[0]!.asked[0]).toBeLessThan(100);
    expect(f.made[0]!.asked[1]).toBe(20);
  });
  it("pays a larger deposit when the miner asks, leaves a channel with an unpaid turn, stops on wrong figures", async () => {
    const errors = [new HttpStatusError(402, "payment_required", "m", { infer: { requiredDeposit: "150" } }), null, new HttpStatusError(402, "payment_required", "m", { infer: { nextState: {} } }), null, new TurnRefusedError(["the cost is wrong"])];
    const f = fakeChannels({ turn: (n) => { if (errors[n]) throw errors[n]; } });
    const p = new Payer({ limits: { topUp: 100n, maxChannel: 300n, budget: 900n }, open: f.open, log: () => undefined });
    await p.turn(ask(10));
    expect(f.made[0]!.deposit).toBe(200n);
    await p.turn(ask(10));
    expect(f.made).toHaveLength(2);
    expect(f.made[0]!.closed).toBe(true);
    await expect(p.turn(ask(10))).rejects.toThrow("nothing was signed");
    await expect(p.turn(ask(10))).rejects.toBeInstanceOf(InferError);
    expect(f.made).toHaveLength(2);
  });
});
