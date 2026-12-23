import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { params } from "@infer/config";
import { LiveLine } from "@/components/landing/live-line";
import { DotSolid, type Solid } from "@/components/landing/shapes";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { LinkButton } from "@/components/ui/button";
import { brand } from "@/config/brand";
import { copy } from "@/config/copy";
import { onOwnChain } from "@/config/phase";
import { getDeployment } from "@/lib/deployment";
import { duration } from "@/lib/doc-values";
import { env } from "@/lib/env";
import { tokenAddress } from "@/lib/token";

export const metadata: Metadata = { alternates: { canonical: "/" } };
const c = copy.landing;
const oneIn = Math.round(10_000 / params.audit.rateBps);
const { minerBps, networkBps, auditBps } = params.split;
const fill = (s: string) => s.replace("{n}", String(oneIn)).replace("{miner}", `${minerBps / 100}%`).replace("{window}", duration(params.dispute.challengeWindow));

const solids: Solid[] = ["coin", "chip", "links", "tiers"];
const glow = "drop-shadow-[0_0_14px_color-mix(in_srgb,var(--color-accent)_45%,transparent)]";
const textLink = "underline decoration-line-strong underline-offset-4 hover:text-accent";

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="border-t border-line">
      <div className="mx-auto w-full max-w-[90rem] px-5 py-12 sm:px-16 sm:py-24">
        <h2 id={id} className="max-w-3xl text-2xl font-bold sm:text-3xl">{title}</h2>
        {children}
      </div>
    </section>
  );
}

function Phase({ label, title, points, art, children }: { label: string; title: string; points: readonly string[]; art: ReactNode; children: ReactNode }) {
  return (
    <li className="flex min-w-0 flex-col rounded-xl border border-line bg-panel p-6 sm:p-8">
      <div aria-hidden className="flex h-10 items-center">{art}</div>
      <p className="mt-7 text-sm text-accent">{label}</p>
      <h3 className="mt-2 text-xl font-bold sm:text-2xl">{title}</h3>
      <ul className="mt-5 grid gap-3 text-muted">{points.map((p) => <li key={p}>{fill(p)}</li>)}</ul>
      <div className="mt-auto pt-9">{children}</div>
    </li>
  );
}

/** One fee, split between miner, verifiers and audits. */
const split = <div className="flex h-3 w-full max-w-72 gap-1">{[[minerBps, "bg-accent"], [networkBps, "bg-accent/40"], [auditBps, "bg-fg"]].map(([part, tone]) => <i key={tone} className={`rounded-full ${tone}`} style={{ flex: part }} />)}</div>;
/** Ten tokens, one coin. */
const exchange = <div className="flex items-center gap-1 sm:gap-1.5">{Array.from({ length: 10 }, (_, i) => <i key={i} className="size-2.5 rounded-full bg-accent/40 sm:size-3" />)}<i className="mx-2 h-px w-6 sm:mx-3 sm:w-8 bg-line-strong" /><i className="size-9 rounded-full bg-accent" /></div>;
const miner = <LinkButton href="/miner" prefetch={false} variant="secondary">{c.actions.miner}</LinkButton>;

export default function Landing() {
  const open = getDeployment() !== null;
  const close = open ? c.close.open : c.close.soon;
  return (
    <>
      <aside aria-label="Announcement" className="border-b border-line bg-panel px-5 py-2.5 text-center text-sm text-muted">
        {tokenAddress ? c.announce.after : c.announce.before} {!open && `${c.announce.notStarted} `}<Link href="/swap" prefetch={false} className="inline-block text-fg underline underline-offset-4 hover:text-accent">{tokenAddress ? c.announce.link : c.announce.details}</Link>
      </aside>
      <SiteHeader />
      <main id="main">
        <section className="mx-auto w-full max-w-[90rem] px-5 pt-6 text-center sm:px-16 sm:pt-12">
          <h1 className="mx-auto max-w-5xl text-[1.625rem] leading-[1.1] font-bold sm:text-5xl">{c.hero.lead} <span className="block text-accent sm:inline-block">{c.hero.accent}</span></h1>
          <p className="mx-auto mt-3 max-w-xl text-[0.9375rem] leading-snug text-balance text-muted sm:mt-4 sm:text-base">{c.lede}</p>
          <div className="mt-4 flex flex-wrap justify-center gap-3 sm:mt-6">
            <LinkButton href="/app" prefetch={false}>{c.actions.app}</LinkButton>
            <LinkButton href={brand.links.paper} variant="secondary">{c.actions.paper}</LinkButton>
          </div>
        </section>

        {/* Part of the first screen, so it is tighter than the sections below. */}
        <section aria-labelledby="how" className="mx-auto w-full max-w-[90rem] px-5 pt-6 pb-10 sm:px-16 sm:pt-10 sm:pb-24">
          <h2 id="how" className="text-lg font-bold sm:text-2xl">{c.how.title}</h2>
          <ol className="mt-2 grid gap-x-10 gap-y-2.5 sm:mt-3 sm:grid-cols-2 sm:gap-y-8 lg:grid-cols-4">
            {c.how.steps.map((s, i) => (
              <li key={s.name} className="grid grid-cols-[3.75rem_minmax(0,1fr)] items-center gap-x-4 sm:block">
                <DotSolid kind={solids[i]!} className={`aspect-square w-full sm:-ml-3 sm:max-w-44 ${glow}`} />
                <div>
                  <h3 className="leading-snug font-bold sm:mt-3 sm:text-lg"><span className="mr-2.5 text-accent tnum">{i + 1}</span>{s.name}</h3>
                  <p className="text-sm leading-snug text-muted sm:mt-1 sm:text-[0.9375rem]">{fill(s.body)}</p>
                </div>
              </li>
            ))}
          </ol>
          <div className="mt-6 flex flex-wrap items-baseline justify-between gap-x-10 gap-y-4 sm:mt-10">
            <Link href="/docs/how-it-works" className={textLink}>{c.how.link}</Link>
            {open && env.apiUrl && <LiveLine api={env.apiUrl} labels={c.live} />}
          </div>
        </section>

        <Section id="uses" title={c.uses.title}>
          <ul className="mt-7 grid border-t border-line sm:mt-9 lg:grid-cols-3 lg:border-t-0 lg:gap-5">
            {c.uses.list.map((u) => (
              <li key={u.href} className="group relative flex min-w-0 flex-col border-line py-6 max-lg:not-last:border-b max-lg:last:pb-0 lg:rounded-xl lg:border lg:bg-panel lg:p-8 lg:transition-colors lg:hover:border-line-strong">
                <h3 className="text-lg font-bold sm:text-xl">{u.name}</h3>
                <p className="mt-2 max-w-xl text-muted sm:mt-3">{fill(u.body)}</p>
                {/* The link covers the whole card. */}
                <p className="mt-auto pt-4 sm:pt-7"><Link href={u.href} className="text-accent after:absolute after:inset-0">{u.link}<span aria-hidden className="ml-2 inline-block transition-transform group-hover:translate-x-1">→</span></Link></p>
              </li>
            ))}
          </ul>
        </Section>

        <Section id="checks" title={c.verify.title}>
          <div className="mt-8 grid items-start gap-x-20 gap-y-14 lg:grid-cols-2">
            <div className="max-w-xl">
              <p className="sm:text-lg">{fill(c.verify.lead)}</p>
              <p className="mt-5 text-muted">{c.verify.limits}</p>
              <p className="mt-9"><Link href="/docs/trust" className={textLink}>{c.verify.link}</Link></p>
            </div>
            <figure>
              <div aria-hidden className="grid grid-cols-15 gap-2 sm:grid-cols-20 sm:gap-2.5">
                {Array.from({ length: oneIn * 3 }, (_, i) => <i key={i} className={`aspect-square rounded-full ${[Math.floor(oneIn * 0.7), oneIn + 9, oneIn * 2 + 26].includes(i) ? "bg-accent shadow-[0_0_14px_var(--color-accent)]" : "bg-fg/15"}`} />)}
              </div>
              <figcaption className="mt-5 text-sm text-muted">{fill(c.verify.caption)}</figcaption>
            </figure>
          </div>
          <div className="mt-14 grid items-start gap-x-20 gap-y-8 border-t border-line pt-10 sm:mt-20 sm:pt-14 lg:grid-cols-2">
            <div className="max-w-xl">
              <h3 className="text-xl font-bold sm:text-2xl">{c.measured.title}</h3>
              <p className="mt-3 text-muted">{c.measured.intro}</p>
              <p className="mt-6"><Link href="/docs/verification" className={textLink}>{c.measured.link}</Link></p>
            </div>
            <div>
              <dl className="grid gap-5">
                {c.measured.rows.map((r) => (
                  <div key={r.name} className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2">
                    <dt>{r.name}</dt>
                    <dd className="text-muted tnum"><span className="text-fg">{r.passed}</span> of {c.measured.of}</dd>
                    <div aria-hidden className="col-span-2 h-1.5 overflow-hidden rounded-full bg-fg/10"><i className="block h-full rounded-full bg-accent" style={{ width: `${(100 * r.passed) / c.measured.of}%` }} /></div>
                  </div>
                ))}
              </dl>
              <p className="mt-6 text-sm text-muted">{c.measured.note}</p>
            </div>
          </div>
        </Section>

        <Section id="roadmap" title={c.roadmap.title}>
          <ul className="mt-9 grid gap-5 lg:grid-cols-2">
            <Phase {...c.roadmap.now} art={onOwnChain ? exchange : split}>
              {onOwnChain ? <LinkButton href="/bridge" prefetch={false} variant="secondary">{copy.bridge.title}</LinkButton> : miner}
            </Phase>
            <Phase {...c.roadmap.next} art={onOwnChain ? split : exchange}>
              {onOwnChain ? miner : <LinkButton href={brand.links.paper} variant="secondary">{c.actions.paper}</LinkButton>}
            </Phase>
          </ul>
        </Section>

        <section aria-labelledby="close" className="border-t border-line px-5 py-20 text-center sm:py-28">
          <h2 id="close" className="mx-auto max-w-4xl text-3xl leading-tight font-bold sm:text-5xl">{close.lead} <span className="inline-block text-accent">{close.accent}</span></h2>
          <div className="mt-9 flex flex-wrap justify-center gap-3">
            {open ? <LinkButton href="/app" prefetch={false}>{c.actions.app}</LinkButton> : <LinkButton href={brand.links.docs}>{c.actions.docs}</LinkButton>}
            {open ? <LinkButton href={brand.links.docs} variant="secondary">{c.actions.docs}</LinkButton> : brand.links.x && <LinkButton href={brand.links.x} target="_blank" rel="noopener noreferrer" variant="secondary">{c.actions.x}</LinkButton>}
          </div>
        </section>
      </main>
      <SiteFooter />
    </>
  );
}
