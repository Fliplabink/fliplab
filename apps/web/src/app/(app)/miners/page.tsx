import type { Metadata } from "next";
import { MinersPage } from "@/features/miners/list";

export const metadata: Metadata = { title: "Miners" };
export default function Page() {
  return <MinersPage />;
}
