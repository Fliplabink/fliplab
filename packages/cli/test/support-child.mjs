// Stand-in for a coding agent: records its environment, uses the local proxy and saves what it got.
import { readFileSync, writeFileSync } from "node:fs";
const [out, mode, ...rest] = process.argv.slice(2);
const env = process.env;
const post = async (url, headers, body) => {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, text: await res.text() };
};
const result = { env: { ...env }, rest };
const claude = { "x-api-key": "", authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`, "anthropic-version": "2023-06-01" };
if (mode === "claude") {
  result.noToken = await post(`${env.ANTHROPIC_BASE_URL}/v1/messages`, { authorization: "Bearer wrong" }, {});
  result.first = await post(`${env.ANTHROPIC_BASE_URL}/v1/messages?beta=true`, claude, { model: "x", max_tokens: 40, messages: [{ role: "user", content: "say hello" }] });
  result.second = await post(`${env.ANTHROPIC_BASE_URL}/v1/messages`, claude, { model: "x", max_tokens: 40, stream: true, tools: [{ name: "ls", input_schema: { type: "object" } }], messages: [{ role: "user", content: "use a tool" }] });
} else {
  result.config = readFileSync(`${env.CODEX_HOME}/config.toml`, "utf8");
  result.first = await post(`${env.OPENAI_BASE_URL}/responses`, { authorization: `Bearer ${env.OPENAI_API_KEY}` }, { model: "x", stream: true, input: [{ role: "user", content: [{ type: "input_text", text: "say hello" }] }] });
}
writeFileSync(out, JSON.stringify(result));
process.exit(7);
