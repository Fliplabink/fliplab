import { cn } from "@/components/ui/cn";
import { brand } from "@/config/brand";

/** The project's account on X, as an icon. Nothing while brand.ts names none. */
export function XLink({ className }: { className?: string }) {
  if (!brand.links.x) return null;
  return (
    <a href={brand.links.x} target="_blank" rel="noopener noreferrer" aria-label={`${brand.name} on X`} className={cn("grid size-9 shrink-0 place-items-center rounded-full text-muted transition-colors hover:bg-raised hover:text-fg", className)}>
      <svg aria-hidden viewBox="0 0 24 24" className="size-4" fill="currentColor"><path d="M18.24 2.25h3.31l-7.23 8.26 8.5 11.24h-6.66l-5.21-6.82-5.97 6.82H1.68l7.73-8.84L1.25 2.25h6.83l4.71 6.23zm-1.16 17.52h1.83L7.08 4.13H5.12z" /></svg>
    </a>
  );
}
