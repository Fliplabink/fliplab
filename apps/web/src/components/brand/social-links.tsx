import { cn } from "@/components/ui/cn";
import { brand } from "@/config/brand";

const all = [
  { href: brand.links.github, label: `${brand.name} on GitHub`, path: "M12 .3a12 12 0 0 0-3.79 23.39c.6.11.82-.26.82-.58v-2.03c-3.34.73-4.04-1.61-4.04-1.61-.55-1.39-1.34-1.76-1.34-1.76-1.09-.75.08-.73.08-.73 1.21.08 1.84 1.24 1.84 1.24 1.07 1.84 2.81 1.31 3.5 1 .1-.78.42-1.31.76-1.61-2.67-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.13-.3-.54-1.52.11-3.18 0 0 1.01-.32 3.3 1.23a11.5 11.5 0 0 1 6.01 0c2.29-1.55 3.3-1.23 3.3-1.23.65 1.66.24 2.88.12 3.18.77.84 1.23 1.91 1.23 3.22 0 4.61-2.81 5.62-5.48 5.92.43.37.81 1.1.81 2.22v3.29c0 .32.22.7.83.58A12 12 0 0 0 12 .3z" },
  { href: brand.links.x, label: `${brand.name} on X`, path: "M18.24 2.25h3.31l-7.23 8.26 8.5 11.24h-6.66l-5.21-6.82-5.97 6.82H1.68l7.73-8.84L1.25 2.25h6.83l4.71 6.23zm-1.16 17.52h1.83L7.08 4.13H5.12z" },
].filter((l) => l.href);

/** The project's accounts on GitHub and X, as icons. One that brand.ts does not name is left out. */
export function SocialLinks({ className }: { className?: string }) {
  return (
    <div className={cn("flex shrink-0 items-center", className)}>
      {all.map((l) => (
        <a key={l.href} href={l.href} target="_blank" rel="noopener noreferrer" aria-label={l.label} className="grid h-9 w-8 place-items-center rounded-full text-muted transition-colors hover:bg-raised hover:text-fg sm:w-9">
          <svg aria-hidden viewBox="0 0 24 24" className="size-4" fill="currentColor"><path d={l.path} /></svg>
        </a>
      ))}
    </div>
  );
}
