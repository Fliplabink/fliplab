"use client";
import { createContext, useContext, useId, type ComponentProps, type ReactNode } from "react";
import { cn } from "./cn";

const Ctx = createContext<{ id: string; describedBy?: string; invalid: boolean } | null>(null);
/** Label, hint and error around one control. The control inside picks up its id and error state by itself. */
export function Field({ label, hint, error, children, className }: { label: ReactNode; hint?: ReactNode; error?: ReactNode; children: ReactNode; className?: string }) {
  const id = useId();
  const describedBy = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined;
  return (
    <div className={cn("grid content-start gap-1.5", className)}>
      <label htmlFor={id} className="text-sm">{label}</label>
      <Ctx.Provider value={{ id, invalid: !!error, ...(describedBy ? { describedBy } : {}) }}>{children}</Ctx.Provider>
      {hint && <p id={`${id}-hint`} className="text-xs text-muted">{hint}</p>}
      {error && <p id={`${id}-error`} role="alert" className="text-xs text-danger">{error}</p>}
    </div>
  );
}
function useField() {
  const c = useContext(Ctx);
  return c ? { id: c.id, "aria-describedby": c.describedBy, "aria-invalid": c.invalid || undefined } : {};
}
const control = "w-full min-w-0 border border-line-strong bg-bg px-3 text-sm text-fg placeholder:text-muted hover:border-fg focus:border-accent aria-invalid:border-danger disabled:border-line disabled:text-muted";
export function Input({ className, ...rest }: ComponentProps<"input">) {
  return <input autoComplete="off" spellCheck={false} {...useField()} className={cn(control, "min-h-11", className)} {...rest} />;
}
export function Select({ className, ...rest }: ComponentProps<"select">) {
  return <select {...useField()} className={cn(control, "min-h-11", className)} {...rest} />;
}
export function Textarea({ className, rows = 4, ...rest }: ComponentProps<"textarea">) {
  return <textarea rows={rows} {...useField()} className={cn(control, "py-2.5 leading-relaxed", className)} {...rest} />;
}
