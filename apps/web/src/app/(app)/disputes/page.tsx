import type { Metadata } from "next";
import { DisputesPage } from "@/features/disputes/list";

export const metadata: Metadata = { title: "Disputes" };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
export default async function Page({ searchParams }: { searchParams: Promise<{ work?: string | string[]; turn?: string | string[] }> }) {
  const q = await searchParams;
  return <DisputesPage work={one(q.work)} turn={one(q.turn)} />;
}
