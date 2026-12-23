import { brand } from "@/config/brand";
/** Decorative: the name always stands next to it or in the link's label. */
export function Mark({ className }: { className?: string }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={brand.logo.mark} alt="" width={28} height={28} className={className} />;
}
