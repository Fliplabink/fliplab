import type { ReactNode } from "react";
import { cn } from "./cn";

export function PageHeader({ title, description, badges, actions }: { title: ReactNode; description?: ReactNode; badges?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-8 flex flex-wrap items-end justify-between gap-x-8 gap-y-4">
      <div className="max-w-2xl">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-3xl font-bold">{title}</h1>
          {badges}
        </div>
        {description && <p className="mt-3 text-muted">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-3">{actions}</div>}
    </header>
  );
}

export function Panel({ title, actions, children, className, flush }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; /** No inner padding, for tables. */ flush?: boolean }) {
  return (
    <section className={cn("min-w-0 overflow-hidden border border-line bg-panel", className)}>
      {(title || actions) && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
          {title && <h2 className="text-base font-bold">{title}</h2>}
          {actions}
        </div>
      )}
      <div className={flush ? "" : "p-4 sm:p-5"}>{children}</div>
    </section>
  );
}

/** One number with its name. Pass null or undefined when the value is not known; it shows a dash, never a zero. */
export function Stat({ label, value, hint, className }: { label: ReactNode; value: ReactNode; hint?: ReactNode; className?: string }) {
  return (
    <div className={cn("min-w-0", className)}>
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-1 text-xl font-bold tnum">{value ?? "—"}</div>
      {hint && <div className="mt-1 text-xs text-muted">{hint}</div>}
    </div>
  );
}

export function EmptyState({ title, children, action }: { title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="grid justify-items-start gap-3 p-5 sm:p-6">
      <span aria-hidden className="grid grid-cols-3 gap-0.5">{Array.from({ length: 6 }, (_, i) => <i key={i} className="size-2 rounded-xs border border-line-strong" />)}</span>
      <p className="font-bold">{title}</p>
      {children && <div className="max-w-prose text-sm text-muted">{children}</div>}
      {action}
    </div>
  );
}

export function Skeleton({ lines = 3, className }: { lines?: number; className?: string }) {
  return (
    <div role="status" className={cn("grid gap-2 p-5", className)}>
      <span className="sr-only">Loading</span>
      {Array.from({ length: lines }, (_, i) => <span key={i} aria-hidden className="block h-4 animate-block rounded bg-raised" style={{ width: `${92 - ((i * 23) % 45)}%` }} />)}
    </div>
  );
}
