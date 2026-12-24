import path from "node:path";
import type { NextConfig } from "next";
import { getChain, localIds, mainnetIds, ports } from "@infer/config";
import { z } from "zod";
import { checkTokenAddress, loadDeployment } from "./scripts/deployment";

const root = path.resolve(process.cwd(), "../..");
const local = (port: number) => `http://127.0.0.1:${port}`;
const optionalUrl = z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional());

const env = z
  .object({
    NEXT_PUBLIC_CHAIN_ID: z.preprocess((v) => (v === "" || v === undefined ? undefined : v), z.coerce.number().int().default(31337)),
    NEXT_PUBLIC_SITE_URL: optionalUrl,
    NEXT_PUBLIC_STAGE: z.string().optional(),
    NEXT_PUBLIC_TOKEN_ADDRESS: z.string().regex(/^(0x[0-9a-fA-F]{40})?$/).optional(),
    NEXT_PUBLIC_VAULT_ADDRESS: z.string().regex(/^(0x[0-9a-fA-F]{40})?$/).optional(),
    NEXT_PUBLIC_TOKEN_RPC: optionalUrl,
    NEXT_PUBLIC_RPC_PRIMARY: optionalUrl,
    NEXT_PUBLIC_RPC_SECONDARY: optionalUrl,
    NEXT_PUBLIC_API_URL: optionalUrl,
    NEXT_PUBLIC_GATEWAY_URL: optionalUrl,
    NEXT_PUBLIC_EVIDENCE_URL: optionalUrl,
    NEXT_PUBLIC_MARKETPLACE_URL: optionalUrl,
    NEXT_PUBLIC_FAUCET_URL: optionalUrl,
    NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID: z.string().optional(),
    NEXT_PUBLIC_POINTS: z.enum(["", "0", "1"]).optional(),
    NEXT_PUBLIC_DEMO: z.enum(["", "0", "1"]).optional(),
    ALLOW_MISSING_DEPLOYMENT: z.enum(["", "0", "1"]).optional(),
  })
  .parse(process.env);

if (process.env.VERCEL && !process.env.NEXT_PUBLIC_CHAIN_ID) throw new Error("NEXT_PUBLIC_CHAIN_ID must be set for hosted builds");

const chainId = env.NEXT_PUBLIC_CHAIN_ID;
const chain = getChain(chainId);
const isLocal = localIds.includes(chainId);
if (mainnetIds.includes(chainId) && env.NEXT_PUBLIC_DEMO === "1") throw new Error("NEXT_PUBLIC_DEMO=1 is not allowed on mainnet builds");

const deployment = loadDeployment({ dir: path.join(root, "deployments"), chainId, allowMissing: env.ALLOW_MISSING_DEPLOYMENT === "1" });
checkTokenAddress(env.NEXT_PUBLIC_TOKEN_ADDRESS ?? "", deployment);

const demoWallet = isLocal && env.NEXT_PUBLIC_DEMO === "1";
const walletConnect = Boolean(env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID);
const faucet = chain.testnet === true;

/** Values the browser code reads. Local-chain builds fall back to the demo stack's ports; other chains stay empty when unset. */
const publicEnv = {
  NEXT_PUBLIC_CHAIN_ID: String(chainId),
  NEXT_PUBLIC_SITE_URL: env.NEXT_PUBLIC_SITE_URL ?? "",
  NEXT_PUBLIC_TOKEN_ADDRESS: env.NEXT_PUBLIC_TOKEN_ADDRESS ?? "",
  NEXT_PUBLIC_VAULT_ADDRESS: env.NEXT_PUBLIC_VAULT_ADDRESS ?? "",
  NEXT_PUBLIC_TOKEN_RPC: env.NEXT_PUBLIC_TOKEN_RPC ?? "",
  NEXT_PUBLIC_STAGE: env.NEXT_PUBLIC_STAGE ?? "",
  NEXT_PUBLIC_RPC_PRIMARY: env.NEXT_PUBLIC_RPC_PRIMARY ?? chain.rpcUrls.default.http[0] ?? "",
  NEXT_PUBLIC_RPC_SECONDARY: env.NEXT_PUBLIC_RPC_SECONDARY ?? "",
  NEXT_PUBLIC_API_URL: env.NEXT_PUBLIC_API_URL ?? (isLocal ? local(ports.api) : ""),
  NEXT_PUBLIC_GATEWAY_URL: env.NEXT_PUBLIC_GATEWAY_URL ?? (isLocal ? local(ports.gateway) : ""),
  NEXT_PUBLIC_EVIDENCE_URL: env.NEXT_PUBLIC_EVIDENCE_URL ?? (isLocal ? local(ports.evidence) : ""),
  NEXT_PUBLIC_MARKETPLACE_URL: env.NEXT_PUBLIC_MARKETPLACE_URL ?? (isLocal ? local(ports.marketplace) : ""),
  NEXT_PUBLIC_FAUCET_URL: env.NEXT_PUBLIC_FAUCET_URL ?? (isLocal ? local(ports.faucet) : ""),
  NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID: env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID ?? "",
  NEXT_PUBLIC_POINTS: env.NEXT_PUBLIC_POINTS ?? "",
  NEXT_PUBLIC_DEMO: env.NEXT_PUBLIC_DEMO ?? "",
  NEXT_PUBLIC_DEPLOYMENT: deployment,
};

const isDev = process.env.NODE_ENV === "development";
const connectSrc = ["'self'", "https:", "wss:", ...(isLocal || isDev ? ["http://127.0.0.1:*", "http://localhost:*", "ws://127.0.0.1:*", "ws://localhost:*"] : [])];
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  `connect-src ${connectSrc.join(" ")}`,
  `frame-src ${walletConnect ? "https://verify.walletconnect.com https://verify.walletconnect.org" : "'none'"}`,
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

const distDir = process.env.NEXT_DIST_DIR || ".next";
const src = (p: string) => path.join(process.cwd(), "src", p);

const config: NextConfig = {
  distDir,
  // The container image runs the traced server only (apps/web/Dockerfile).
  output: process.env.NEXT_STANDALONE === "1" ? "standalone" : undefined,
  // Limits the workers of a build that shares its machine.
  ...(process.env.BUILD_CPUS ? { experimental: { cpus: Number(process.env.BUILD_CPUS) } } : {}),
  reactStrictMode: true,
  poweredByHeader: false,
  outputFileTracingRoot: root,
  env: publicEnv,
  eslint: { ignoreDuringBuilds: true },
  // Side builds share one tsconfig; types are checked with `pnpm typecheck` there.
  typescript: { ignoreBuildErrors: distDir !== ".next" },
  async redirects() {
    return [{ source: "/tflip", destination: "/points", permanent: false }];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: csp },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
      // PowerShell hands other types over as bytes, and the command in the miner's guide needs text.
      { source: "/files/:name*.ps1", headers: [{ key: "Content-Type", value: "text/plain; charset=utf-8" }] },
    ];
  },
  webpack(cfg, { webpack }) {
    // Optional code is swapped for an empty module at compile time, so it never reaches builds that must not have it.
    // scripts/check-demo-code.mjs checks the result after every build.
    const leaveOut = (request: RegExp, stand: string) => cfg.plugins.push(new webpack.NormalModuleReplacementPlugin(request, src(stand)));
    if (!demoWallet) leaveOut(/connectors[\\/]demo-wallet(\.ts)?$/, "lib/connectors/none.ts");
    if (!walletConnect) leaveOut(/connectors[\\/]wallet-connect(\.ts)?$/, "lib/connectors/none.ts");
    if (!faucet) leaveOut(/faucet[\\/]faucet-panel(\.tsx)?$/, "components/faucet/unavailable.tsx");
    cfg.resolve.alias = { ...cfg.resolve.alias, "pino-pretty": false, "@react-native-async-storage/async-storage": false };
    return cfg;
  },
};
export default config;
