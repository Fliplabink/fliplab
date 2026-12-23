"use client";
import { Crash } from "@/components/crash";
/** Keeps the shell and the wallet connection while one page fails. */
export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <Crash reset={reset} {...(error.digest ? { digest: error.digest } : {})} />;
}
