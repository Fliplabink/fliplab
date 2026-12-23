"use client";
import type { NetworkStats } from "@infer/protocol";
import { useEffect, useState } from "react";

type Labels = { miners: string; demo: string; settled: string; audits: string };
/** Counts from the indexer. Shows nothing at all until, and unless, the service answers. */
export function LiveLine({ api, labels }: { api: string; labels: Labels }) {
  const [s, setS] = useState<NetworkStats | null>(null);
  useEffect(() => {
    if (!api) return;
    const c = new AbortController();
    fetch(`${api}/v1/stats`, { signal: c.signal })
      .then((r) => (r.ok ? (r.json() as Promise<NetworkStats>) : null))
      .then((v) => v && typeof v.minersActive === "number" && setS(v))
      .catch(() => {});
    return () => c.abort();
  }, [api]);
  return (
    <p className="min-h-12 text-sm text-muted sm:min-h-6">
      {s && (
        <>
          <strong className="text-fg">{s.minersActive.toLocaleString("en")}</strong> {labels.miners}
          {s.minersDemo > 0 && <> ({s.minersDemo.toLocaleString("en")} {labels.demo})</>},{" "}
          <strong className="text-fg">{(s.sessionsSettled + s.channelsSettled).toLocaleString("en")}</strong> {labels.settled},{" "}
          <strong className="text-fg">{(s.auditsPassed + s.auditsFailed).toLocaleString("en")}</strong> {labels.audits}
        </>
      )}
    </p>
  );
}
