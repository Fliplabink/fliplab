"use client";
import { params } from "@infer/config";
import { Panel } from "@/components/ui";
import { Facts, Steps, TextLink, type Step } from "@/features/shared/bits";
import { duration } from "@/lib/doc-values";
import { formatBps } from "@/lib/format";

const { split, dispute, channel, miner } = params;
const steps: Step[] = [
  { name: "Pick a miner", body: "Each miner sets its own price. The panel on this page shows that price, the stake behind it and how its sampled audits went." },
  { name: "Pay into a contract", body: "Open a channel with one deposit for many turns, or put a flat fee in escrow for a single answer. The miner cannot take either by itself." },
  { name: "Ask", body: "Your message goes to the miner and the answer streams back. The chain only gets hashes." },
  { name: "Sign", body: "The miner signs each turn. This page checks its hashes and its price, then asks your signer to sign the new total." },
  { name: "Close", body: "The record goes on-chain, the miner is owed the last total you signed, and the rest of your deposit comes back." },
  { name: "Doubt it, if you need to", when: `${duration(dispute.challengeWindow)} to act`, body: <>The miner&apos;s share stays held during this time. You can check the evidence and <TextLink href="/disputes">open a dispute</TextLink>.</> },
];

/** Fills the page while there is nothing to chat with yet: what will happen, what can go wrong, what not to send. */
export function HowSessionsWork() {
  return (
    <>
      <Panel title="How a session works"><Steps items={steps} /></Panel>
      <div className="grid items-start gap-6 xl:grid-cols-2">
        <Panel title="If something goes wrong">
          <Facts rows={[
            ["Nobody takes it", "You can take the whole fee back once the time you set runs out."],
            ["Taken, no answer", `You can take the fee back. The miner loses ${formatBps(miner.livenessSlashBps)} of its stake, but never more than the fee.`],
            ["Channel goes quiet", `Close it from your side. The miner has ${duration(channel.challengePeriod)} to post a newer total you signed.`],
          ]} />
        </Panel>
        <Panel title="Before you type">
          <div className="grid gap-3 text-sm">
            <p>Prompts are not secret. The miner reads them, and the evidence holds the full text for anyone who asks for its hash. Leave out passwords, keys and personal data.</p>
            <p className="text-muted">Of each fee, {formatBps(split.minerBps)} goes to the miner, {formatBps(split.networkBps)} to verifiers and {formatBps(split.auditBps)} to audits. <TextLink href="/docs/trust">What you are trusting</TextLink></p>
          </div>
        </Panel>
      </div>
    </>
  );
}
