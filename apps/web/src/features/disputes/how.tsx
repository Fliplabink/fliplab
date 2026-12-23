"use client";
import { params } from "@infer/config";
import { Panel } from "@/components/ui";
import { claimText, Facts, money, Steps, type Step } from "@/features/shared/bits";
import { duration } from "@/lib/doc-values";
import { claims } from "./claims";

const { dispute, verifier } = params;
const steps: Step[] = [
  { name: "Someone objects", when: `within ${duration(dispute.challengeWindow)} of the record`, body: "They name one turn and say what is wrong with it. The payment freezes, and the miner cannot withdraw its stake." },
  { name: "The miner answers", when: `within ${duration(dispute.responseDeadline)}`, body: "It shows the turn, proves that it belongs to the recorded transcript, and signs. If it stays silent, anyone can record a fraud verdict." },
  { name: "Down to one turn", when: `${duration(dispute.responseDeadline)} per move`, body: "Only when the two sides disagree about the transcript itself. They halve the range of turns until one is left." },
  { name: "Verifiers decide", body: `They run that turn again, compare fingerprints and give a public reason. Until ${verifier.minSetSize} independent verifiers are active, the operator's own key decides, and the verdict says so.` },
  { name: "Time to appeal", when: duration(dispute.appealWindow), body: "Nothing is taken yet. Public evidence can still overturn the verdict." },
  { name: "The result is carried out", body: "If fraud is upheld, the miner loses its whole stake and is banned, and the buyer is refunded. If the claim is frivolous, the bond goes to the audit pool and the payment is released on its normal schedule." },
];

export function HowDisputesRun() {
  return <Panel title="How a dispute runs"><Steps items={steps} /></Panel>;
}

/** Shown until a wallet is connected. After that the form says the same, for the claim and the wallet at hand. */
export function ClaimsAndBonds() {
  return (
    <>
      <Panel title="What you can claim">
        <dl className="grid gap-4 text-sm">{claims.map((c) => <div key={c.id}><dt className="font-bold">{claimText[c.id]}</dt><dd className="mt-0.5 text-muted">{c.help}</dd></div>)}</dl>
      </Panel>
      <Panel title="What it costs to open one">
        <Facts rows={[["The buyer", "No bond for the first dispute on that work"], ["An active verifier", "No bond"], ["Anyone else", `${money(dispute.challengeBond)}, back if fraud is upheld`]]} />
      </Panel>
    </>
  );
}
