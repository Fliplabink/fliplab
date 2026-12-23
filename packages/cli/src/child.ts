import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import path from "node:path";

export type Agent = "claude" | "codex";
/** Settings of other providers or keys that would win over the local proxy, and secrets the agent has no use for. */
const REMOVED = [
  "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "ANTHROPIC_CUSTOM_HEADERS",
  "OPENAI_ORG_ID", "OPENAI_ORGANIZATION", "OPENAI_PROJECT", "CODEX_API_KEY", "INFER_KEYSTORE", "INFER_KEYSTORE_PASSWORD",
];
/** The child's environment. The parent's own environment and every file of the user stay as they are. */
export function childEnv(parent: NodeJS.ProcessEnv, a: { proxyUrl: string; token: string; modelId: string; contextLength?: number; codexHome?: string }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...parent };
  for (const k of REMOVED) delete env[k];
  const bypass = [...new Set([...(parent.NO_PROXY ?? parent.no_proxy ?? "").split(",").filter(Boolean), "127.0.0.1", "localhost"])].join(",");
  return Object.assign(env, {
    ANTHROPIC_BASE_URL: a.proxyUrl, ANTHROPIC_AUTH_TOKEN: a.token, ANTHROPIC_MODEL: a.modelId, ANTHROPIC_SMALL_FAST_MODEL: a.modelId,
    ANTHROPIC_DEFAULT_OPUS_MODEL: a.modelId, ANTHROPIC_DEFAULT_SONNET_MODEL: a.modelId, ANTHROPIC_DEFAULT_HAIKU_MODEL: a.modelId,
    OPENAI_BASE_URL: `${a.proxyUrl}/v1`, OPENAI_API_KEY: a.token, NO_PROXY: bypass, no_proxy: bypass,
    // Without this the agent assumes a window far larger than open models have and never shortens its history.
    ...(a.contextLength ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(a.contextLength) } : {}), ...(a.codexHome ? { CODEX_HOME: a.codexHome } : {}),
  });
}
const toml = (s: string) => JSON.stringify(s);
export function codexConfig(a: { proxyUrl: string; modelId: string; contextLength?: number }): string {
  return [
    `model = ${toml(a.modelId)}`, 'model_provider = "local"', ...(a.contextLength ? [`model_context_window = ${a.contextLength}`] : []), "",
    "[model_providers.local]", 'name = "Local payment proxy"', `base_url = ${toml(`${a.proxyUrl}/v1`)}`, 'env_key = "OPENAI_API_KEY"', 'wire_api = "responses"', "",
  ].join("\n");
}
/** A config folder of its own for one run (owner-only). The user's ~/.codex is not read or changed. */
export async function makeCodexHome(config: string): Promise<{ dir: string; remove: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "codex-home-"));
  await writeFile(path.join(dir, "config.toml"), config, { mode: 0o600 });
  return { dir, remove: () => rm(dir, { recursive: true, force: true }) };
}
/** Runs the agent in this terminal and returns its exit code. Ctrl-C goes to the agent, so the channel can still be closed. */
export function runChild(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: "inherit" });
    const ignore = () => undefined;
    const forward = (s: NodeJS.Signals) => void child.kill(s);
    process.on("SIGINT", ignore);
    process.on("SIGTERM", forward);
    process.on("SIGHUP", forward);
    const done = () => {
      process.off("SIGINT", ignore);
      process.off("SIGTERM", forward);
      process.off("SIGHUP", forward);
    };
    child.once("error", (e) => (done(), reject(e)));
    child.once("exit", (code, signal) => (done(), resolve(code ?? 128 + (signal ? constants.signals[signal] : 0))));
  });
}
