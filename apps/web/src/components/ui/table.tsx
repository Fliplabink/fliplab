import type { CSSProperties, ReactNode, TdHTMLAttributes, ThHTMLAttributes } from "react";
import { cn } from "./cn";

/** Below 640px each row becomes a two-column block. Only visually: the roles below keep it a table for screen readers. */
const stacked = "max-sm:block max-sm:[&>tr]:grid max-sm:[&>tr]:grid-cols-2 max-sm:[&>tr]:gap-x-4 max-sm:[&>tr]:gap-y-4 max-sm:[&>tr]:p-4 max-sm:[&_td]:p-0 max-sm:[&_td]:text-left max-sm:[&_td]:whitespace-normal";

/**
 * Keeps its header in view. On narrow screens it scrolls sideways, or, with `stack`, shows each row as a block: give the
 * cells a `label` then, and `role="row"` to the rows. Rows are plain <tr>.
 */
export function Table({ head, children, caption, maxHeight = "70vh", stack }: { head: ReactNode; children: ReactNode; /** Read by screen readers. */ caption: string; maxHeight?: string; stack?: boolean }) {
  return (
    <div className={cn("overflow-auto", stack ? "sm:max-h-(--table-height)" : "max-h-(--table-height)")} style={{ "--table-height": maxHeight } as CSSProperties} tabIndex={0} role="region" aria-label={caption}>
      <table role={stack ? "table" : undefined} className={cn("w-full border-collapse text-left text-sm", stack && "max-sm:block")}>
        <caption className="sr-only">{caption}</caption>
        <thead role={stack ? "rowgroup" : undefined} className={cn("top-0 z-10 bg-panel shadow-[inset_0_-1px_0_var(--color-line)]", stack ? "max-sm:sr-only sm:sticky" : "sticky")}><tr role={stack ? "row" : undefined}>{head}</tr></thead>
        <tbody role={stack ? "rowgroup" : undefined} className={cn("[&>tr]:border-b [&>tr]:border-line [&>tr:hover]:bg-raised [&>tr:last-child]:border-0", stack && stacked)}>{children}</tbody>
      </table>
    </div>
  );
}
type Num = { /** Right-aligned with even digits. */ num?: boolean };
export function Th({ num, className, ...rest }: ThHTMLAttributes<HTMLTableCellElement> & Num) {
  return <th scope="col" className={cn("px-4 py-2.5 text-xs font-normal whitespace-nowrap text-muted", num && "text-right", className)} {...rest} />;
}
/** `label` names the value where a stacked table hides its header. */
export function Td({ num, className, label, children, ...rest }: TdHTMLAttributes<HTMLTableCellElement> & Num & { label?: string }) {
  return (
    <td className={cn("px-4 py-3 align-top whitespace-nowrap", num && "text-right tnum", className)} {...rest}>
      {label && <span aria-hidden className="mb-0.5 block text-xs text-muted sm:hidden">{label}</span>}
      {children}
    </td>
  );
}
