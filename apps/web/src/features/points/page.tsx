"use client";
import { AddressLink, EmptyState, PageHeader, Panel, Table, Td, Th } from "@/components/ui";
import { Load, TextLink } from "@/features/shared/bits";
import { apiUrl, useApi } from "@/lib/api";
import { formatInt } from "@/lib/format";

type Overview = {
  start: number; end: number; days: number; finishedDays: number; final: boolean; roundsPerDay: number; pointsPerDay: string; mostPerMinerAndDay: string; given: string;
  miners: { miner: string; points: string; passed: number }[];
  models: { modelId: string; answers: number; rightPercent: number; tokensPerSecond: number | null }[];
};

/** The auditor sits next to the read API on the same server. */
const base = apiUrl.replace(/\/s\/api$/, "/s/auditor");
const day = (seconds: number) => new Date(seconds * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

export function PointsPage() {
  const q = useApi<Overview>("/points", { base, refetchInterval: 60_000 });
  return (
    <>
      <PageHeader title="Points for early miners" description="Test questions for miners while there are few customers. Each reply is checked. Points are not a token: they cannot be sent, sold or exchanged today." actions={<TextLink href="/whitepaper">Read the rules</TextLink>} />
      <Load q={q} lines={6} title="The points could not be loaded">
        {(o) => (
          <div className="grid gap-6">
            <Panel>
              <dl className="grid gap-5 sm:grid-cols-4">
                {([
                  ["Programme", `${day(o.start)} to ${day(o.end - 1)}`],
                  ["Days finished", `${o.finishedDays} of ${o.days}`],
                  ["Points given", o.given],
                  ["Limits for each day", `${o.pointsPerDay} in total, ${o.mostPerMinerAndDay} for each miner`],
                ] as const).map(([name, value]) => <div key={name}><dt className="text-sm text-muted">{name}</dt><dd className="mt-1 tnum">{value}</dd></div>)}
              </dl>
              <p className="mt-5 text-sm text-muted">One point is meant to become one coin in the first block of our own network. That network does not exist yet and has no date. If it never starts, points are worth nothing.</p>
            </Panel>
            <Panel flush>
              {o.miners.length ? (
                <Table caption="Points by miner" head={<><Th>Miner</Th><Th num>Checks passed</Th><Th num>Points</Th></>}>
                  {o.miners.map((m) => <tr key={m.miner}><Td><AddressLink address={m.miner} internal={`/miners/${m.miner}`} /></Td><Td num>{formatInt(m.passed)}</Td><Td num>{m.points}</Td></tr>)}
                </Table>
              ) : <EmptyState title="No points yet">Points appear here after the first day with a passed check. A day ends at midnight UTC.</EmptyState>}
            </Panel>
            {o.models.length > 0 && (
              <Panel flush>
                <Table caption="What the test questions show" head={<><Th>Model</Th><Th num>Checked replies</Th><Th num>Right answers</Th><Th num>Tokens per second, median</Th></>}>
                  {o.models.map((m) => <tr key={m.modelId}><Td>{m.modelId}</Td><Td num>{formatInt(m.answers)}</Td><Td num>{m.rightPercent}%</Td><Td num>{m.tokensPerSecond ?? "–"}</Td></tr>)}
                </Table>
              </Panel>
            )}
          </div>
        )}
      </Load>
    </>
  );
}
