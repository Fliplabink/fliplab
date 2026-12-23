import { mainnetIds } from "@infer/config";
import type { MetadataRoute } from "next";
import { brand } from "@/config/brand";
import { env } from "@/lib/env";

export const dynamic = "force-static";
/** Test and demo builds stay out of search engines. */
export default function robots(): MetadataRoute.Robots {
  if (!mainnetIds.includes(env.chainId) || !brand.domain) return { rules: { userAgent: "*", disallow: "/" } };
  return { rules: { userAgent: "*", allow: "/" }, sitemap: `${brand.domain}/sitemap.xml` };
}
