"use client";
import { useEffect, useState } from "react";
import type { Hex } from "@infer/protocol";
import type { CloseOutcome } from "@infer/sdk";
import { Button, TxLink } from "@/components/ui";
import { explainError } from "@/lib/errors";
import { useWallet } from "@/lib/wallet";
import { money } from "@/features/shared/bits";
import { same } from "@/features/shared/chain";
import { channelStore, loadSessionKey, openSession, walletIdentity } from "@/features/inference/identity";

/** Cooperative close from the record this browser keeps. Without a record there is nothing to sign, and it says so. */
export function CloseChannel({ id, signer, onClosed }: { id: Hex; signer: Hex; onClosed?: (o: CloseOutcome) => void }) {
  const w = useWallet();
  const [record, setRecord] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<CloseOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { void channelStore().get(id).then((r) => setRecord(!!r)); }, [id]);
  if (record === null) return null;
  const key = loadSessionKey();
  const identity = key && same(key.address, signer) ? key : w.walletClient && same(w.address, signer) ? walletIdentity(w.walletClient) : null;
  if (!record || !identity)
    return <p className="text-muted">{!record ? "This browser has no record of the turns, so it cannot close together with the miner. Use the browser you chatted in, or close without the miner below." : "The session key for this channel is not in this tab. Use the tab that made it, or close without the miner below."}</p>;
  return (
    <div className="grid justify-items-start gap-3">
      <p className="text-muted">You and the miner sign the final amount. It settles at once and the rest of the deposit comes back.</p>
      <Button size="sm" busy={busy} onClick={async () => {
        setBusy(true); setError(null);
        try {
          const done = await (await openSession(identity, id)).close({ timeoutMs: 45_000 });
          setOut(done);
          onClosed?.(done);
          void w.refresh();
        } catch (e) {
          setError(explainError(e));
        } finally {
          setBusy(false);
        }
      }}>Close and settle</Button>
      <div role="status" aria-live="polite" className="grid gap-1">
        {busy && <p>Asking the miner for the final result and checking its evidence.</p>}
        {error && <p className="text-danger">{error}</p>}
        {out?.cooperative && <p>Closed. {money(out.paid)} paid. {out.tx && <TxLink hash={out.tx.hash} />}</p>}
        {out && !out.cooperative && <p>The miner did not co-sign, so a close was started from your side. Come back after the challenge period to settle. {out.note}</p>}
      </div>
    </div>
  );
}
