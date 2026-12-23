import type { Hex, Job, SignedMessage } from "@infer/protocol";
import type { WebSocket } from "ws";

type Outgoing = { op: "message"; message: SignedMessage } | { op: "job"; job: Job } | { op: "error"; message: string };
/** Rooms a socket has joined, with the address that opened each private one. */
type Client = { ip: string; rooms: Map<Hex, Hex | null>; alive: boolean };
const MAX_BUFFERED = 1024 * 1024;
export const MAX_ROOMS = 50;

/** Live fan-out inside this process. Run one instance; clients also poll the history, so a restart loses nothing. */
export function createHub(maxPerIp: number) {
  const clients = new Map<WebSocket, Client>();
  const send = (ws: WebSocket, m: Outgoing) => {
    if (ws.readyState !== ws.OPEN) return;
    // A reader that cannot keep up is dropped before it fills the memory of the server.
    if (ws.bufferedAmount > MAX_BUFFERED) { ws.terminate(); return; }
    ws.send(JSON.stringify(m));
  };
  const beat = setInterval(() => {
    for (const [ws, c] of clients) {
      if (!c.alive) { ws.terminate(); continue; }
      c.alive = false;
      ws.ping();
    }
  }, 30_000);
  beat.unref();
  return {
    send,
    /** False when this address already has too many sockets. */
    add(ws: WebSocket, ip: string): boolean {
      let n = 0;
      for (const c of clients.values()) if (c.ip === ip) n++;
      if (n >= maxPerIp) return false;
      const c: Client = { ip, rooms: new Map(), alive: true };
      clients.set(ws, c);
      ws.on("pong", () => { c.alive = true; });
      ws.on("close", () => clients.delete(ws));
      ws.on("error", () => ws.terminate());
      return true;
    },
    join(ws: WebSocket, roomId: Hex, who: Hex | null): boolean {
      const c = clients.get(ws);
      if (!c || (c.rooms.size >= MAX_ROOMS && !c.rooms.has(roomId))) return false;
      c.rooms.set(roomId, who);
      return true;
    },
    leave: (ws: WebSocket, roomId: Hex) => { clients.get(ws)?.rooms.delete(roomId); },
    message(m: SignedMessage) { for (const [ws, c] of clients) if (c.rooms.has(m.roomId)) send(ws, { op: "message", message: m }); },
    /** Public jobs go to everyone, because the job board is not a room. */
    job(job: Job, isPrivate: boolean) { for (const [ws, c] of clients) if (!isPrivate || c.rooms.has(job.roomId)) send(ws, { op: "job", job }); },
    /** Takes away the rooms that a now blocked address had opened. */
    evict(who: Hex) { for (const c of clients.values()) for (const [room, by] of c.rooms) if (by === who) c.rooms.delete(room); },
    size: () => clients.size,
    close() { clearInterval(beat); for (const ws of clients.keys()) ws.close(1001); },
  };
}
