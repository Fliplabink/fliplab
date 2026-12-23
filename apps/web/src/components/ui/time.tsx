"use client";
import { useEffect, useState, type ReactNode } from "react";
import { formatDuration, formatUnix } from "@/lib/format";

/** Current unix time in the browser; null while rendering on the server, so markup matches. */
export function useNow(everyMs = 1000): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    tick();
    const t = setInterval(tick, everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}
/** Time left until a unix time. Shows `done` once it has passed. */
export function Countdown({ to, done = "ended", prefix }: { to: number | null | undefined; done?: ReactNode; prefix?: ReactNode }) {
  const now = useNow();
  if (!to) return <>—</>;
  return <time dateTime={new Date(to * 1000).toISOString()} title={formatUnix(to)} className="tnum">{now === null ? formatUnix(to) : now >= to ? done : <>{prefix}{formatDuration(to - now)}</>}</time>;
}
export function TimeAgo({ at }: { at: number | null | undefined }) {
  const now = useNow(10_000);
  if (!at) return <>—</>;
  const age = now === null ? null : now - at;
  return <time dateTime={new Date(at * 1000).toISOString()} title={formatUnix(at)} className="tnum">{age === null ? formatUnix(at) : age < 0 ? formatUnix(at) : age < 5 ? "just now" : `${formatDuration(age).split(" ")[0]} ago`}</time>;
}
