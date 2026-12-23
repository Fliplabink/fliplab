import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { mainnetIds, parseDeployment, type Deployment } from "@infer/config";


/**
 * The contract addresses a build uses, as JSON text. Empty when there is no file. On mainnet a missing file stops the
 * build: the site would look finished but could not do anything.
 */
export function loadDeployment({ dir, chainId, allowMissing }: { dir: string; chainId: number; allowMissing: boolean }): string {
  const file = path.join(dir, `${chainId}.json`);
  if (!existsSync(file)) {
    if (mainnetIds.includes(chainId) && !allowMissing) throw new Error(`deployments/${chainId}.json is missing. Commit it, or set ALLOW_MISSING_DEPLOYMENT=1 for a site without contracts`);
    return "";
  }
  const d = parseDeployment(readFileSync(file, "utf8"));
  if (d.chainId !== chainId) throw new Error(`deployments/${chainId}.json is for chain ${d.chainId}`);
  return JSON.stringify(d);
}

/** On our own chain the traded token is the one behind the bridge, not the coin. */
export const tokenOf = (d: Deployment) => d.bridge?.token ?? d.contracts.InferenceToken;

/** The site must not sell one token and take payment in another. */
export function checkTokenAddress(token: string, deployment: string): void {
  if (!token || !deployment) return;
  const deployed = tokenOf(parseDeployment(deployment));
  if (deployed.toLowerCase() !== token.toLowerCase()) throw new Error(`NEXT_PUBLIC_TOKEN_ADDRESS is ${token} but the deployment uses ${deployed}`);
}
