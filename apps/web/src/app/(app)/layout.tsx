import type { ReactNode } from "react";
import { Providers } from "@/components/shell/providers";
import { Shell } from "@/components/shell/shell";

/** Everything under the dashboard. Wallet code is loaded here and nowhere above it. */
export default function AppLayout({ children }: { children: ReactNode }) {
  return <Providers><Shell>{children}</Shell></Providers>;
}
