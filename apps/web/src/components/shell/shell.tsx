"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAccount } from "wagmi";
import { useEffect, useState, type ReactNode } from "react";
import { Mark } from "@/components/brand/mark";
import { SocialLinks } from "@/components/brand/social-links";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { cn } from "@/components/ui/cn";
import { brand } from "@/config/brand";
import { copy } from "@/config/copy";
import { chain, started, tokenChain } from "@/lib/chain";
import { getDeployment } from "@/lib/deployment";
import { ConnectButton, useWallet } from "@/lib/wallet";
import { MarketGate } from "./market-gate";
import { isAt, navGroups, type NavItem } from "./nav";

function Nav({ label }: { label: string }) {
  const path = usePathname();
  const list = (items: NavItem[]) => (
    <ul>
      {items.map((i) => {
        const on = isAt(path, i.href);
        return (
          <li key={i.href}>
            <Link href={i.href} aria-current={on ? "page" : undefined} className={cn("flex min-h-9 items-center rounded-full border px-3 text-sm", on ? "border-line bg-raised text-fg" : "border-transparent text-muted hover:text-fg")}>
              {i.label}
            </Link>
          </li>
        );
      })}
    </ul>
  );
  return (
    <nav aria-label={label} className="grid gap-6">
      {navGroups.map((g) => g.closed ? (
        <details key={g.title} open={g.items.some((i) => isAt(path, i.href))} className="group">
          <summary className="mb-1 flex min-h-9 list-none items-center justify-between px-3 text-sm text-fg [&::-webkit-details-marker]:hidden">
            {g.title}<span aria-hidden className="size-1.5 rotate-45 border-r border-b border-muted transition-transform group-open:rotate-225" />
          </summary>
          {list(g.items)}
        </details>
      ) : (
        <div key={g.title}><p className="mb-1.5 px-3 text-sm text-fg">{g.title}</p>{list(g.items)}</div>
      ))}
    </nav>
  );
}

/** The chain the page in view works on. Trading happens where the token lives, the bridge has an end on both. */
function usePageChain() {
  const path = usePathname();
  const { chainId } = useAccount();
  if (!started || path === "/swap") return tokenChain;
  return path === "/bridge" && chainId === tokenChain.id ? tokenChain : chain;
}

function NetworkGuard() {
  const on = usePageChain();
  const w = useWallet(on);
  if (!w.wrongNetwork) return null;
  return (
    <div role="alert" className="flex flex-wrap items-center gap-4 border-b border-danger px-4 py-3 text-sm sm:px-8">
      <span>Your wallet is on another network. Transactions are off until it is on {on.name}.</span>
      <Button size="sm" variant="danger" disabled={w.switching} onClick={() => void w.switchNetwork().catch(() => {})}>Switch network</Button>
    </div>
  );
}

/**
 * Stands between `<main>` and the page. The router hands the page over as a lazy node that waits for the error screen's
 * script. When such a node is the direct child of an element and its script lands just after React paused on it, React starts
 * that element a second time against markup it has already stepped into, reports error 418 and draws the page again.
 * A component may be started twice, an element may not. e2e/hydration.spec.ts reproduces the timing.
 */
function PageSlot({ children }: { children: ReactNode }) {
  return children;
}

export function Shell({ children }: { children: ReactNode }) {
  const [menu, setMenu] = useState(false);
  const path = usePathname();
  const on = usePageChain();
  useEffect(() => setMenu(false), [path]);
  return (
    <div className="lg:grid lg:min-h-dvh lg:grid-cols-[15rem_minmax(0,1fr)]">
      <aside className="hidden border-r border-line lg:block">
        <div className="sticky top-0 flex h-dvh flex-col overflow-y-auto p-4">
          <Link href="/" className="mb-8 flex items-center gap-3 px-3 py-2 text-lg font-bold"><Mark className="size-7 shrink-0" />{brand.shortName}</Link>
          <Nav label="Main" />
        </div>
      </aside>
      <div className="flex min-h-dvh min-w-0 flex-col">
        <header className="sticky top-0 z-20 flex min-h-16 items-center justify-between gap-2 border-b border-line bg-bg/85 sm:gap-3 px-4 backdrop-blur-md sm:px-8">
          <Link href="/" className="lg:hidden" aria-label={`${brand.name}, home`}><Mark className="size-7" /></Link>
          <p className="hidden items-center gap-2 text-xs text-muted sm:flex"><span aria-hidden className={`size-1.5 rounded-full ${getDeployment() ? "bg-accent" : "bg-muted"}`} />{chain.name}{!started && ", not started"}</p>
          <div className="flex items-center gap-1 sm:gap-2">
            <SocialLinks className="max-[22rem]:hidden" />
            {/* Before the start there is nothing to do with a wallet, so the button steps back. */}
            <ConnectButton size="sm" on={on} quiet={!getDeployment()} />
            <Button size="sm" variant="ghost" className="lg:hidden" aria-haspopup="dialog" onClick={() => setMenu(true)}>Menu</Button>
          </div>
        </header>
        <NetworkGuard />
        <main id="main" tabIndex={-1} className="mx-auto w-full max-w-[88rem] flex-1 px-4 py-8 outline-none sm:px-8"><PageSlot><MarketGate>{children}</MarketGate></PageSlot></main>
        <footer className="flex items-center justify-between gap-4 border-t border-line px-4 py-2 text-xs text-muted sm:px-8">
          <p>{copy.notAudited} <Link href="/docs/trust" className="text-fg underline underline-offset-4">What you are trusting</Link></p>
          <SocialLinks className="-mr-2" />
        </footer>
      </div>
      <Modal open={menu} onClose={() => setMenu(false)} title="Menu" side><Nav label="Mobile" /></Modal>
    </div>
  );
}
