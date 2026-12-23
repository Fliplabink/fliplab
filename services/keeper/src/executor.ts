import type { Deployment } from "@infer/config";
import { contractAbis, errText, type ChainClient, type Logger } from "@infer/indexer";
import { BaseError, ContractFunctionRevertedError, createWalletClient, custom, type Account, type Hex } from "viem";
import type { Action } from "./actions.js";

export type Outcome = "sent" | "skipped" | "rejected" | "failed";
type Retry = { failures: number; nextAt: number };
const BASE_DELAY_MS = 30_000;
const MAX_DELAY_MS = 3_600_000;
/** After a success the index needs a moment to see the event; do not repeat the action meanwhile. */
const SETTLE_MS = 60_000;

export const revertName = (e: unknown): string | null => {
  if (!(e instanceof BaseError)) return null;
  const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
  return r instanceof ContractFunctionRevertedError ? (r.data?.errorName ?? r.reason ?? r.signature ?? "reverted") : null;
};

/** Simulates, sends and waits, one transaction at a time. A failing action backs off; the next one still runs. */
export class Executor {
  readonly #retry = new Map<string, Retry>();
  constructor(private readonly o: { client: ChainClient; deployment: Deployment; log: Logger; receiptTimeoutMs?: number; now?: () => number }) {}

  #now() { return (this.o.now ?? Date.now)(); }

  async execute(a: Action, account: Account): Promise<Outcome> {
    const { client, deployment, log } = this.o;
    const state = this.#retry.get(a.key);
    if (state && state.nextAt > this.#now()) return "skipped";
    const again = () => {
      const failures = (state?.failures ?? 0) + 1;
      this.#retry.set(a.key, { failures, nextAt: this.#now() + Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (failures - 1)) });
    };
    let request;
    try {
      ({ request } = await client.simulateContract({
        account, address: deployment.contracts[a.contract], abi: contractAbis[a.contract], functionName: a.functionName, args: a.args,
      }));
    } catch (e) {
      again();
      const reason = revertName(e);
      if (reason) log.info("not due", { action: a.key, reason });
      else log.warn("simulation failed", { action: a.key, error: errText(e) });
      return reason ? "rejected" : "failed";
    }
    try {
      const wallet = createWalletClient({ account, chain: client.chain, transport: custom({ request: client.request as never }) });
      const hash: Hex = await wallet.writeContract(request as never);
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: this.o.receiptTimeoutMs ?? 90_000 });
      if (receipt.status !== "success") {
        again();
        log.error("transaction reverted", { action: a.key, hash });
        return "failed";
      }
      this.#retry.set(a.key, { failures: 0, nextAt: this.#now() + SETTLE_MS });
      log.info("done", { action: a.key, hash, gasUsed: receipt.gasUsed.toString() });
      return "sent";
    } catch (e) {
      again();
      log.error("transaction failed", { action: a.key, error: errText(e) });
      return "failed";
    }
  }

  async runAll(actions: readonly Action[], account: Account): Promise<Record<Outcome, number>> {
    const out: Record<Outcome, number> = { sent: 0, skipped: 0, rejected: 0, failed: 0 };
    for (const a of actions) out[await this.execute(a, account)]++;
    // Forget entries that expired long ago, so the map stays small over months.
    for (const [k, v] of this.#retry) if (v.nextAt < this.#now() - 2 * MAX_DELAY_MS) this.#retry.delete(k);
    return out;
  }
}
