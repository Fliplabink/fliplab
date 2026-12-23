"use client";
import { useQuery } from "@tanstack/react-query";
import type { Hex, MinerDetail, WorkSummary } from "@infer/protocol";
import { Button, Chip, EmptyState, HashLink, Panel, Stat, Table, Td, Th } from "@/components/ui";
import { TxStatus, useTx } from "@/lib/tx";
import { useContracts } from "@/lib/deployment";
import { useWallet } from "@/lib/wallet";
import { LoadMore, money, TimeLeft } from "@/features/shared/bits";
import { usePages } from "@/features/shared/chain";

type Row = { id: Hex; gross: bigint; held: bigint; releasableAt: number; frozen: boolean; withdrawn: boolean; refunded: boolean; ready: boolean };
const BATCH = 40;

/** Held and withdrawable amounts per work. The list of works comes from the indexer, every amount from the vault contract. */
function useEarnings(works: WorkSummary[]) {
  const { publicClient } = useWallet();
  const vault = useContracts()?.EarningsVault;
  const ids = works.filter((w) => w.status === "Settled").map((w) => w.id);
  return useQuery({
    queryKey: ["earnings", ids], enabled: !!publicClient && !!vault, refetchInterval: 15_000, placeholderData: (d) => d,
    queryFn: () => Promise.all(ids.map(async (id): Promise<Row> => {
      const [e, ready] = await Promise.all([
        publicClient!.readContract({ ...vault!, functionName: "earningOf", args: [id] }), publicClient!.readContract({ ...vault!, functionName: "isWithdrawable", args: [id] }),
      ]);
      return { id, gross: e[2], held: e[3], releasableAt: Number(e[4]), frozen: e[5], withdrawn: e[6], refunded: e[7], ready };
    })),
  });
}

export function Earnings({ miner, api }: { miner: Hex; api: MinerDetail | undefined }) {
  const tx = useTx();
  const works = usePages<WorkSummary>(`/v1/sessions?miner=${miner}`, { limit: 50 });
  const channels = usePages<WorkSummary>(`/v1/channels?miner=${miner}`, { limit: 50 });
  const mine = [...(works.data ?? []), ...(channels.data ?? [])].filter((w) => w.miner?.toLowerCase() === miner.toLowerCase());
  const rows = useEarnings([...new Map(mine.map((w) => [w.id, w])).values()]);
  const open = (rows.data ?? []).filter((r) => !r.withdrawn && !r.refunded && r.held > 0n).sort((a, b) => a.releasableAt - b.releasableAt);
  const ready = open.filter((r) => r.ready);
  return (
    <Panel title="Earnings" flush actions={
      <Button size="sm" busy={tx.busy} disabled={!ready.length} onClick={() => void tx.run({ label: "Withdraw fees", contract: "EarningsVault", functionName: "withdrawMany", args: [ready.slice(0, BATCH).map((r) => r.id)] })}>
        {ready.length ? `Withdraw ${money(ready.slice(0, BATCH).reduce((s, r) => s + r.held, 0n))}` : "Nothing to withdraw"}
      </Button>
    }>
      <div className="grid grid-cols-1 gap-5 p-4 min-[420px]:grid-cols-3 sm:p-5">
        <Stat label="Held in challenge window" value={api ? money(api.earnings.held) : null} />
        <Stat label="Withdrawable" value={api ? money(api.earnings.withdrawable) : null} />
        <Stat label="Withdrawn so far" value={api ? money(api.earnings.withdrawn) : null} />
      </div>
      {tx.state.phase !== "idle" && <div className="px-4 pb-4 sm:px-5"><TxStatus tx={tx} /></div>}
      {open.length ? (
        <Table caption="Fees not withdrawn yet" head={<><Th>Work</Th><Th num>Paid by buyer</Th><Th num>Your share</Th><Th>Release</Th></>}>
          {open.map((r) => (
            <tr key={r.id}><Td><HashLink hash={r.id} href={`/sessions/${r.id}`} copy={false} /></Td><Td num>{money(r.gross)}</Td><Td num>{money(r.held)}</Td><Td>{r.frozen ? <Chip tone="danger">Frozen by a dispute</Chip> : r.ready ? <Chip tone="ok">Ready</Chip> : <>in <TimeLeft to={r.releasableAt} done="moments" /></>}</Td></tr>
          ))}
        </Table>
      ) : <EmptyState title="No fees waiting">When a session or channel settles, your share is held here until its challenge window closes.</EmptyState>}
      <LoadMore q={works} /><LoadMore q={channels} />
    </Panel>
  );
}
