import { cn } from "@/components/ui/cn";

/** The headings of a long text. Stays in view next to it on wide screens. */
export function Contents({ items, className }: { items: { id: string; text: string }[]; className?: string }) {
  return (
    <nav aria-label="On this page" className={cn("sticky top-24 self-start border-l border-line pl-5 text-sm", className)}>
      <p className="mb-3 text-fg">On this page</p>
      <ul className="grid gap-2">{items.map((h) => <li key={h.id}><a href={`#${h.id}`} className="block py-0.5 text-muted hover:text-fg">{h.text}</a></li>)}</ul>
    </nav>
  );
}
