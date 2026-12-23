/** One JSON object per line. Callers pass counts, ids and error text; never request bodies, IPs or keys. */
export type Logger = { info(msg: string, data?: object): void; warn(msg: string, data?: object): void; error(msg: string, data?: object): void };
export function createLogger(service: string): Logger {
  const write = (level: string) => (msg: string, data: object = {}) => {
    process.stdout.write(`${JSON.stringify({ level, time: new Date().toISOString(), service, msg, ...data })}\n`);
  };
  return { info: write("info"), warn: write("warn"), error: write("error") };
}
export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
/** First line only, with URLs removed: RPC errors can embed provider keys in the URL. */
export const errText = (e: unknown): string => {
  const x = e as { shortMessage?: string; message?: string };
  return String(x?.shortMessage ?? x?.message ?? e).split("\n")[0]!.replace(/(https?|postgres(ql)?|wss?):\/\/\S+/g, "[url]").slice(0, 300);
};
