"use client";
import { useEffect, useRef, useState } from "react";
import type { Chain } from "viem";
import { addressUrl, txUrl } from "@/lib/chain";
import { shortHash } from "@/lib/format";
import { cn } from "./cn";

export function CopyButton({ value, label = "value" }: { value: string; label?: string }) {
  const [state, setState] = useState<"" | "Copied" | "Copy failed">("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      aria-label={`Copy ${label}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setState("Copied");
        } catch {
          setState("Copy failed");
        }
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setState(""), 1500);
      }}
      className="-my-1 min-h-6 shrink-0 px-1.5 text-xs whitespace-nowrap text-muted underline decoration-line-strong underline-offset-4 hover:text-accent"
    >
      <span aria-live="polite">{state || "Copy"}</span>
    </button>
  );
}
/** Text with a copy button. `display` is what is shown; `value` is what is copied. */
export function Copyable({ value, display, label, className }: { value: string; display?: React.ReactNode; label?: string; className?: string }) {
  return <span className={cn("inline-flex max-w-full items-baseline gap-1", className)}><span className="min-w-0" title={value}>{display ?? value}</span><CopyButton value={value} label={label ?? "value"} /></span>;
}

type HashProps = { hash: string; href?: string | null; full?: boolean; copy?: boolean; label?: string };
/** A shortened hash with copy, linked when `href` is given. External links open in a new tab. */
export function HashLink({ hash, href, full, copy = true, label = "hash" }: HashProps) {
  const text = full ? hash : shortHash(hash);
  const external = href?.startsWith("http");
  const body = href ? <a href={href} {...(external ? { target: "_blank", rel: "noreferrer" } : {})} className="underline decoration-line-strong underline-offset-4 hover:text-accent">{text}</a> : text;
  return copy ? <Copyable value={hash} display={body} label={label} /> : <span title={hash}>{body}</span>;
}
/** `internal` links to a page of this app instead of the block explorer. */
export function AddressLink({ address, internal, on, ...rest }: { address: string; internal?: string; on?: Chain } & Pick<HashProps, "full" | "copy">) {
  return <HashLink hash={address} href={internal ?? addressUrl(address, on)} label="address" {...rest} />;
}
export function TxLink({ hash, on, ...rest }: { hash: string; on?: Chain } & Pick<HashProps, "full" | "copy">) {
  return <HashLink hash={hash} href={txUrl(hash, on)} label="transaction hash" {...rest} />;
}
