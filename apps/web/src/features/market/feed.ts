"use client";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { usePublicClient } from "wagmi";
import type { Hex, Page, SignedMessage } from "@infer/protocol";
import { marketplaceUrl, useApi } from "@/lib/api";
import { chain } from "@/lib/chain";
import { checkMessage, passHeaders } from "./messages";

export type LiveState = "connecting" | "live" | "offline";
type Incoming = { op: "message"; message: SignedMessage } | { op: "job" } | { op: "error"; message: string };
export type Checked = SignedMessage & { valid: boolean };

/** History over REST, new messages over a WebSocket that reconnects. While it is down, the history is polled. For a private room `auth` is a signed read pass, sent with both. */
export function useRoomFeed(roomId: Hex | null, auth: SignedMessage | null) {
  const client = usePublicClient({ chainId: chain.id });
  const queries = useQueryClient();
  const [state, setState] = useState<LiveState>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [raw, setRaw] = useState<SignedMessage[]>([]);
  const [checked, setChecked] = useState<Map<string, boolean>>(new Map());
  const headers = useMemo(() => (auth ? passHeaders(auth) : undefined), [auth]);
  const history = useApi<Page<SignedMessage>>(roomId && marketplaceUrl ? `/v1/rooms/${roomId}/messages?limit=100` : null, { base: marketplaceUrl, refetchInterval: state === "live" ? 60_000 : 5_000, ...(headers ? { headers } : {}) });

  useEffect(() => { setRaw([]); setError(null); }, [roomId]);
  useEffect(() => {
    if (!marketplaceUrl) return;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    let stopped = false;
    const connect = () => {
      setState((s) => (s === "live" ? "offline" : s));
      socket = new WebSocket(`${marketplaceUrl.replace(/^http/, "ws")}/v1/ws`);
      socket.onopen = () => { tries = 0; setState("live"); if (roomId) socket?.send(JSON.stringify({ op: "join", roomId, ...(auth ? { auth } : {}) })); };
      socket.onmessage = (e) => {
        let m: Incoming;
        try { m = JSON.parse(String(e.data)) as Incoming; } catch { return; }
        if (m.op === "message" && m.message.roomId === roomId) { const x = m.message; setRaw((l) => (l.some((y) => y.id === x.id) ? l : [...l, x])); }
        else if (m.op === "job") void queries.invalidateQueries({ queryKey: ["api", marketplaceUrl] });
        else if (m.op === "error") setError(m.message);
      };
      socket.onclose = () => { if (stopped) return; setState("offline"); timer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** tries++)); };
    };
    connect();
    return () => { stopped = true; clearTimeout(timer); socket?.close(); };
  }, [roomId, auth, queries]);

  const all = [...(history.data?.items ?? []), ...raw].filter((m, i, l) => l.findIndex((x) => x.id === m.id) === i).sort((a, b) => a.sentAt - b.sentAt || (BigInt(a.nonce) < BigInt(b.nonce) ? -1 : 1));
  const ids = all.map((m) => m.id).join();
  useEffect(() => {
    let live = true;
    const todo = all.filter((m) => !checked.has(m.id));
    if (todo.length) void Promise.all(todo.map(async (m) => [m.id, await checkMessage(m, client)] as const)).then((r) => { if (live) setChecked((c) => new Map([...c, ...r])); });
    return () => { live = false; };
    // `ids` stands for `all`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids, client]);
  const messages: Checked[] = all.filter((m) => checked.has(m.id)).map((m) => ({ ...m, valid: checked.get(m.id)! }));
  return { messages, state, error: error ?? null, loading: !history.data && !history.isError, history, add: (m: SignedMessage) => setRaw((l) => (l.some((y) => y.id === m.id) ? l : [...l, m])) };
}
