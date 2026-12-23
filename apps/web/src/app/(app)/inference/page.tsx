import type { Metadata } from "next";
import { InferencePage } from "@/features/inference/page";

export const metadata: Metadata = { title: "Inference" };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
export default async function Page({ searchParams }: { searchParams: Promise<{ miner?: string | string[] }> }) {
  const q = await searchParams;
  return <InferencePage miner={one(q.miner)} />;
}
