"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

type Group = { title: string; pages: readonly (readonly [string, string])[] };
function List({ groups }: { groups: readonly Group[] }) {
  const path = usePathname();
  return groups.map((g) => (
    <div key={g.title} className="mb-5">
      <p className="mb-1 text-sm text-fg">{g.title}</p>
      <ul>
        {g.pages.map(([slug, title]) => {
          const on = path === `/docs/${slug}`;
          return (
            <li key={slug}>
              <Link href={`/docs/${slug}`} aria-current={on ? "page" : undefined} className={`flex min-h-9 items-center gap-2.5 pl-4 text-sm ${on ? "text-accent" : "text-muted hover:text-fg"}`}>
                {title}
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  ));
}
export function DocsNav({ groups }: { groups: readonly Group[] }) {
  const path = usePathname();
  return (
    <>
      <details key={path} className="mb-8 border border-line-strong lg:hidden">
        <summary className="px-4 py-3 text-sm font-bold">All pages</summary>
        <nav aria-label="Docs" className="px-4 pt-2"><List groups={groups} /></nav>
      </details>
      <nav aria-label="Docs" className="sticky top-24 hidden self-start border-l border-line pl-4 lg:block"><List groups={groups} /></nav>
    </>
  );
}
