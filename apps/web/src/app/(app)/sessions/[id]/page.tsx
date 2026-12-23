import type { Metadata } from "next";
import { WorkPage } from "@/features/work/page";

export const metadata: Metadata = { title: "Session" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <WorkPage id={id} />;
}
