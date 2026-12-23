import type { CreateConnectorFn } from "wagmi";
import { walletConnect } from "wagmi/connectors";
import { brand } from "@/config/brand";
import { env } from "../env";

export function createOptionalConnector(): CreateConnectorFn | null {
  // The WalletConnect client needs browser storage, so it is left out while pages are rendered on the server.
  if (!env.walletConnectProjectId || typeof window === "undefined") return null;
  const url = brand.domain || "http://localhost:3000";
  return walletConnect({
    projectId: env.walletConnectProjectId,
    showQrModal: true,
    metadata: { name: brand.name, description: brand.tagline, url, icons: [url + brand.logo.image] },
  });
}
