"use client";
import { Button, LinkButton } from "@/components/ui/button";
import { copy } from "@/config/copy";

export function Crash({ reset, digest }: { reset: () => void; digest?: string }) {
  return (
    <div role="alert" className="mx-auto grid min-h-[60svh] max-w-2xl content-center justify-items-center gap-6 px-5 text-center">
      <h1 className="text-2xl font-bold">{copy.error.title}</h1>
      <p className="text-muted">{copy.error.body}</p>
      {digest && <p className="text-xs text-muted">Reference {digest}</p>}
      <div className="flex flex-wrap justify-center gap-3"><Button onClick={reset}>Try again</Button><LinkButton href="/status" variant="secondary">Status</LinkButton></div>
    </div>
  );
}
