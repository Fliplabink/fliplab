import type { Metadata } from "next";
import { DealsPage } from "@/features/deals/page";

export const metadata: Metadata = { title: "Deals" };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
export default async function Page({ searchParams }: { searchParams: Promise<{ hashlock?: string | string[]; to?: string | string[]; token?: string | string[]; amount?: string | string[] }> }) {
  const q = await searchParams;
  return <DealsPage hashlock={one(q.hashlock)} to={one(q.to)} token={one(q.token)} amount={one(q.amount)} />;
}
