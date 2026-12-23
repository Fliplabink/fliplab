"use client";
import { Crash } from "@/components/crash";
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <main id="main"><Crash reset={reset} {...(error.digest ? { digest: error.digest } : {})} /></main>;
}
