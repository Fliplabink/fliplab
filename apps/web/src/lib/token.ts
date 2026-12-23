import { getAddress, type Address } from "viem";
import { getDeployment } from "./deployment";
import { env } from "./env";

const d = getDeployment();
/**
 * The product token on `tokenChain`. It exists before the other contracts do, so its address can come from the environment first and
 * from the deployment file later. next.config.ts refuses a build where the two differ.
 */
const raw = (d && (d.bridge?.token ?? d.contracts.InferenceToken)) ?? env.tokenAddress;
export const tokenAddress: Address | null = raw ? getAddress(raw) : null;
