import type { Metadata } from "next";
import { copy } from "@/config/copy";
import { BridgePage } from "@/features/bridge/page";

export const metadata: Metadata = { title: copy.bridge.title };
export default function Page() {
  return <BridgePage />;
}
