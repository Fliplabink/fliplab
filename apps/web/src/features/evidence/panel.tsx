"use client";
import { useState } from "react";
import { fetchEvidence } from "@infer/sdk";
import { verifyEvidence, type EvidenceReport, type Hex, type WorkResult } from "@infer/protocol";
import { Button, Copyable, Panel } from "@/components/ui";
import { formatInt } from "@/lib/format";
import { explainError } from "@/lib/errors";
import { Facts, money } from "@/features/shared/bits";
import { evidenceUrl, useRead } from "@/features/shared/chain";

export type ChainProof = { result: WorkResult; miner: Hex; agent: Hex; signer: Hex; submittedAt: bigint; challengeDeadline: bigint; coSigned: boolean; isChannel: boolean };
/** The recorded proof, read from the chain so that nothing here depends on the indexer. Null when none is recorded. */
export function useChainProof(workId: Hex | null) {
  const q = useRead<ChainProof>("ProofRegistry", "proofOf", workId ? [workId] : null);
  return { ...q, proof: q.data && q.data.submittedAt > 0n ? q.data : null };
}

/** Downloads a bundle, or takes one from disk, and recomputes everything it claims against the on-chain record. */
export function useEvidenceCheck(workId: Hex, proof: ChainProof | null, modelHash?: Hex) {
  const [state, setState] = useState<{ busy: boolean; report: EvidenceReport | null; error: string | null; size: number }>({ busy: false, report: null, error: null, size: 0 });
  const check = (bytes: Uint8Array) => {
    if (!proof) return null;
    const report = verifyEvidence(bytes, { ...proof.result, workId, miner: proof.miner, agent: proof.agent, ...(modelHash ? { modelHash } : {}) });
    setState({ busy: false, report, error: null, size: bytes.length });
    return report;
  };
  const guard = async (load: () => Promise<Uint8Array>) => {
    setState((s) => ({ ...s, busy: true, error: null }));
    try {
      return check(await load());
    } catch (e) {
      setState({ busy: false, report: null, size: 0, error: explainError(e) });
      return null;
    }
  };
  return {
    ...state,
    download: () => guard(() => fetchEvidence(evidenceUrl, proof!.result.evidenceHash)),
    fromFile: (f: File) => guard(async () => new Uint8Array(await f.arrayBuffer())),
  };
}

const Row = ({ ok, children }: { ok: boolean; children: React.ReactNode }) => (
  <li className="flex items-baseline gap-3"><span aria-hidden className={`size-2 shrink-0 ${ok ? "bg-ok" : "bg-danger"}`} /><span><span className="sr-only">{ok ? "Matches: " : "Does not match: "}</span>{children}</span></li>
);

export function EvidencePanel({ workId, modelHash, attested, unavailable }: { workId: Hex; modelHash?: Hex; attested?: number; unavailable?: boolean }) {
  const { proof } = useChainProof(workId);
  const ev = useEvidenceCheck(workId, proof, modelHash);
  const r = ev.report;
  if (!proof) return <Panel title="Evidence"><p className="text-sm text-muted">No proof is recorded yet. The evidence can be checked once the result is on-chain.</p></Panel>;
  const same = (a: string | null | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();
  return (
    <Panel title="Evidence">
      <div className="grid gap-5 text-sm">
        <Facts rows={[
          ["Evidence hash", <Copyable key="h" value={proof.result.evidenceHash} display={<span className="break-all">{proof.result.evidenceHash}</span>} label="evidence hash" />],
          ...(attested === undefined && !unavailable ? [] : [["Availability", unavailable ? <span key="u" className="text-danger">Verifiers stated that it was not served in time</span> : attested ? `Confirmed by ${attested} verifier${attested === 1 ? "" : "s"}` : "Not confirmed by a verifier. Try the download yourself"] as [string, React.ReactNode]]),
        ]} />
        <p className="text-muted">Your browser downloads the bundle and recomputes its hash, every transcript leaf and the root, then compares them with the chain. It does not run the model again. That is what a sampled audit or a dispute does.</p>
        <div className="flex flex-wrap items-center gap-4">
          {evidenceUrl && <Button size="sm" busy={ev.busy} onClick={() => void ev.download()}>Download and check</Button>}
          <label className="inline-flex min-h-9 cursor-pointer items-center border border-line-strong px-3 font-bold focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent hover:border-accent hover:text-accent">
            Check a file<input type="file" accept=".json,application/json,application/octet-stream" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void ev.fromFile(f); }} />
          </label>
        </div>
        <div role="status" aria-live="polite">
          {ev.error && <p className="text-danger">{ev.error}</p>}
          {r && (
            <div className={`grid gap-4 border p-4 ${r.ok ? "border-ok" : "border-danger"}`}>
              <p className="font-bold">{r.ok ? "The bundle matches the on-chain record" : "The bundle does not match the on-chain record"}</p>
              <ul className="grid gap-1.5">
                <Row ok={same(r.evidenceHash, proof.result.evidenceHash)}>Content hash of {formatInt(ev.size)} bytes</Row>
                <Row ok={same(r.transcriptRoot, proof.result.transcriptRoot)}>Transcript root over {r.leaves.length} turn{r.leaves.length === 1 ? "" : "s"}</Row>
                <Row ok={same(r.fingerprintCommitment, proof.result.fingerprintCommitment)}>Fingerprint commitment</Row>
              </ul>
              {r.problems.length > 0 && <ul className="list-disc pl-5 text-danger">{r.problems.map((p) => <li key={p}>{p}</li>)}</ul>}
              {r.bundle && (
                <details>
                  <summary className="cursor-pointer underline underline-offset-4">Show the recorded turns</summary>
                  <ol className="mt-3 grid gap-4">
                    {r.bundle.turns.map((t) => (
                      <li key={t.turnIndex} className="grid gap-2 border-t border-line pt-3">
                        <p className="text-xs text-muted">Turn {t.turnIndex}. {formatInt(t.inputTokens)} tokens in, {formatInt(t.outputTokens)} out, {money(t.cumulativeAmount)} owed so far</p>
                        <p className="break-words whitespace-pre-wrap"><span className="text-muted">Asked: </span>{t.request.messages.at(-1)?.content}</p>
                        <p className="break-words whitespace-pre-wrap"><span className="text-muted">Answered: </span>{t.response.content || "(no text)"}</p>
                      </li>
                    ))}
                  </ol>
                </details>
              )}
            </div>
          )}
        </div>
      </div>
    </Panel>
  );
}
