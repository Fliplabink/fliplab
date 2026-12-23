"use client";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { cn } from "./cn";

/** Native dialog: traps focus, closes on Escape and on a click outside. Children mount only while open. */
export function Modal({ open, onClose, title, children, side }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; /** Full-height sheet on the right, used by the mobile menu. */ side?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const d = ref.current;
    if (open && d && !d.open) d.showModal();
    if (!open && d?.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && onClose()}
      className={cn("border border-line-strong bg-panel text-fg", side ? "my-0 mr-0 ml-auto h-dvh max-h-none w-80 max-w-[88vw]" : "m-auto w-lg max-w-[calc(100vw-2rem)]")}
    >
      {open && (
        <div className="p-5 sm:p-6">
          <div className="mb-5 flex items-start justify-between gap-4">
            <h2 id={id} className="text-lg font-bold">{title}</h2>
            <button type="button" onClick={onClose} className="-my-1 min-h-8 px-2 text-sm text-muted underline underline-offset-4 hover:text-fg">Close</button>
          </div>
          {children}
        </div>
      )}
    </dialog>
  );
}
