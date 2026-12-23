/**
 * Gets the contract addresses from the launch server for this build. DEPLOYMENT_URL is its public address with /deployment.json.
 * With NEXT_PUBLIC_TOKEN_ADDRESS the build waits up to 20 minutes for them, because both servers learn the token at the same time.
 */
import { existsSync, writeFileSync } from "node:fs";

const { DEPLOYMENT_URL: url, NEXT_PUBLIC_CHAIN_ID: chain, NEXT_PUBLIC_TOKEN_ADDRESS: token } = process.env;
const file = new URL(`../../../deployments/${chain}.json`, import.meta.url);
if (!url || existsSync(file)) process.exit(0);
for (const end = Date.now() + (token ? 20 * 60_000 : 0); ; ) {
  const text = await fetch(url, { signal: AbortSignal.timeout(10_000) }).then((r) => (r.ok ? r.text() : null), () => null);
  if (text && JSON.parse(text).chainId === Number(chain)) {
    writeFileSync(file, text);
    console.log(`Contract addresses from ${url}`);
    break;
  }
  if (Date.now() >= end) {
    if (token) throw new Error(`${url} has no contract addresses for chain ${chain}`);
    break; // before the launch: next.config.ts decides whether a build without addresses is allowed
  }
  await new Promise((r) => setTimeout(r, 5_000));
}
