import type { ReactNode } from "react";
import { DotSolid, type Solid } from "@/components/landing/shapes";

/** Takes the place of a whole page that cannot work yet: what is missing, in one or two sentences, and where to go instead. */
export function NotOpen({ title, children, actions, solid = "links" }: { title: ReactNode; children: ReactNode; actions?: ReactNode; solid?: Solid }) {
  return (
    <section className="grid items-center gap-6 border border-line bg-panel p-6 sm:p-12 lg:grid-cols-[minmax(0,1fr)_18rem] lg:p-16">
      <div className="max-w-xl">
        <h2 className="text-2xl font-bold sm:text-3xl">{title}</h2>
        <div className="mt-5 grid gap-4 text-muted">{children}</div>
        {actions && <div className="mt-7 flex flex-wrap gap-3">{actions}</div>}
      </div>
      <DotSolid kind={solid} className="mx-auto aspect-square w-full max-w-56 max-lg:order-first max-lg:mr-0 max-lg:-ml-3 max-lg:max-w-28 lg:max-w-72" />
    </section>
  );
}
