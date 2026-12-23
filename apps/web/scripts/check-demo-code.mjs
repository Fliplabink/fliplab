// Fails a build that is not for the local demo if demo-only code ended up in it.
// The markers are strings that only src/lib/connectors/demo-wallet.ts and the faucet form contain.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const dist = process.env.NEXT_DIST_DIR || ".next";
const chainId = Number(process.env.NEXT_PUBLIC_CHAIN_ID || 31337);
const banned = [];
if (!([31337, 35472].includes(chainId) && process.env.NEXT_PUBLIC_DEMO === "1")) banned.push("infer.demo-wallet.key", "anvil_setBalance");
if ([4663, 35470].includes(chainId)) banned.push("/v1/faucet");
const found = [];
for (const dir of ["static", "server"])
  for (const f of readdirSync(path.join(dist, dir), { recursive: true, withFileTypes: true })) {
    if (!f.isFile() || !f.name.endsWith(".js")) continue;
    const file = path.join(f.parentPath, f.name);
    const text = readFileSync(file, "utf8");
    for (const b of banned) if (text.includes(b)) found.push(`${file}: ${b}`);
  }
if (found.length) {
  console.error(`Demo-only code in a build for chain ${chainId}:\n${found.join("\n")}`);
  process.exit(1);
}
console.log(`Demo code check passed for chain ${chainId} (${banned.length} markers).`);
