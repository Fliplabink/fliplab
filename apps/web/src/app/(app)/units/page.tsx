import type { Metadata } from "next";
import { UnitsPage } from "@/features/units/page";

export const metadata: Metadata = { title: "Compute units" };
export default function Page() {
  return <UnitsPage />;
}
