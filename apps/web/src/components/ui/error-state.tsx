"use client";
import type { ReactNode } from "react";
import { ApiError } from "@/lib/api";
import { chain, started } from "@/lib/chain";
import { getDeployment } from "@/lib/deployment";
import { Button } from "./button";

/** What went wrong in one sentence, with a retry when `onRetry` is given. */
export function ErrorState({ error, title = "This could not be loaded", onRetry }: { error?: unknown; title?: ReactNode; onRetry?: () => void }) {
  if (!getDeployment() && error instanceof ApiError && error.code === "not_configured")
    return (
      <div role="status" className="grid gap-2 p-5 sm:p-6">
        <p className="font-bold">{started ? "The marketplace is not open yet" : `${chain.name} has not started yet`}</p>
        <p className="text-sm text-muted">There is nothing to show until {started ? `its contracts are on ${chain.name}` : "it makes its first block"}.</p>
      </div>
    );
  const message = error instanceof ApiError && error.code === "not_configured" ? "This build has no service address for this data." : error instanceof Error ? error.message : typeof error === "string" ? error : null;
  return (
    <div role="alert" className="grid justify-items-start gap-3 p-5 sm:p-6">
      <p className="font-bold text-danger">{title}</p>
      {message && <p className="text-sm text-muted">{message}</p>}
      {onRetry && <Button variant="secondary" size="sm" onClick={onRetry}>Try again</Button>}
    </div>
  );
}
