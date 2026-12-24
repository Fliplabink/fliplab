import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PointsPage } from "@/features/points/page";
import { env } from "@/lib/env";

export const metadata: Metadata = { title: "Points for early miners" };
export default function Page() {
  if (!env.points) notFound();
  return <PointsPage />;
}
