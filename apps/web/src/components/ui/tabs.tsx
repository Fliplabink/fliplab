"use client";
import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "./cn";

export type TabItem = { id: string; label: ReactNode; content: ReactNode };
/** Uncontrolled by default; pass `value` and `onChange` to control it. Arrow keys move between tabs. */
export function Tabs({ items, value, onChange, label }: { items: TabItem[]; value?: string; onChange?: (id: string) => void; label: string }) {
  const [own, setOwn] = useState(items[0]?.id ?? "");
  const base = useId();
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const current = value ?? own;
  const pick = (id: string) => { setOwn(id); onChange?.(id); };
  const onKey = (e: KeyboardEvent) => {
    const i = items.findIndex((t) => t.id === current);
    const next = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    const t = items[(next + items.length) % items.length];
    if (t) { pick(t.id); refs.current.get(t.id)?.focus(); }
  };
  const active = items.find((t) => t.id === current) ?? items[0];
  return (
    <div className="min-w-0">
      <div role="tablist" aria-label={label} onKeyDown={onKey} className="flex gap-1.5 overflow-x-auto p-1 -m-1">
        {items.map((t) => (
          <button
            key={t.id} type="button" role="tab" id={`${base}-t-${t.id}`} aria-selected={t.id === active?.id} aria-controls={`${base}-p-${t.id}`} tabIndex={t.id === active?.id ? 0 : -1}
            ref={(el) => { if (el) refs.current.set(t.id, el); else refs.current.delete(t.id); }}
            onClick={() => pick(t.id)}
            className={cn("min-h-10 rounded-full border px-4 text-sm whitespace-nowrap", t.id === active?.id ? "border-line bg-raised font-bold" : "border-transparent text-muted hover:text-fg")}
          >{t.label}</button>
        ))}
      </div>
      {items.map((t) => (
        <div key={t.id} role="tabpanel" id={`${base}-p-${t.id}`} aria-labelledby={`${base}-t-${t.id}`} hidden={t.id !== active?.id} className="pt-6">{t.id === active?.id && t.content}</div>
      ))}
    </div>
  );
}
