// Stands in for the coding agent in the CLI flow: one Anthropic-style request through the proxy that the CLI set up.
const { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_MODEL: model } = process.env;
if (!base?.startsWith("http://127.0.0.1:") || !token || process.env.INFER_KEYSTORE_PASSWORD) throw new Error("The environment is not the one the CLI promises");
const res = await fetch(`${base}/v1/messages`, {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01" },
  body: JSON.stringify({ model, max_tokens: 64, messages: [{ role: "user", content: "Say hello." }] }),
});
const reply = await res.json();
if (!res.ok) throw new Error(JSON.stringify(reply));
console.log(`AGENT ${JSON.stringify({ role: reply.role, stop: reply.stop_reason, text: reply.content?.[0]?.text, args: process.argv.slice(2) })}`);
