import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { brand } from "@/config/brand";
import { PointsPage } from "@/features/points/page";
import { env } from "@/lib/env";

export const metadata: Metadata = { title: `Mine ${brand.token.early}` };
export default function Page() {
  if (!env.points) notFound();
  return <PointsPage />;
}
