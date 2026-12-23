import type { MetadataRoute } from "next";
import { brand } from "@/config/brand";
import { docPages } from "@/lib/docs";

export const dynamic = "force-static";
export default function sitemap(): MetadataRoute.Sitemap {
  const base = brand.domain || "http://localhost:3000";
  const app = ["/app", "/inference", "/miners", "/miner", "/units", "/stake", "/rewards", "/explorer", "/disputes", "/swap", "/bridge", "/market", "/deals", "/contracts", "/status"];
  return ["", brand.links.paper, "/docs", ...docPages.map((p) => `/docs/${p.slug}`), ...app].map((p) => ({ url: base + p }));
}
