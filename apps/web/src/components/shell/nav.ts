import { brand } from "@/config/brand";
import { copy } from "@/config/copy";
import { chain } from "@/lib/chain";

export type NavItem = { href: string; label: string };
/** `closed` groups start folded, unless they hold the page in view. */
export const navGroups: { title: string; closed?: boolean; items: NavItem[] }[] = [
  {
    title: "Compute",
    items: [
      { href: "/app", label: "Overview" }, { href: "/inference", label: "Inference" }, { href: "/miners", label: "Miners" }, { href: "/miner", label: "Miner console" },
      { href: "/rewards", label: "Rewards" }, { href: "/explorer", label: "Explorer" },
    ],
  },
  { title: "Token", items: [{ href: "/swap", label: `Buy ${brand.token.ticker}` }, { href: "/bridge", label: copy.bridge.title }, { href: "/stake", label: "Stake" }] },
  {
    title: "More",
    closed: true,
    items: [
      { href: "/units", label: "Compute units" }, { href: "/market", label: "Agent market" }, { href: "/deals", label: "Deals" }, { href: "/disputes", label: "Disputes" },
      { href: "/contracts", label: "Contracts" }, { href: "/status", label: "Status" }, ...(chain.testnet ? [{ href: "/faucet", label: copy.faucet.title }] : []),
      { href: brand.links.docs, label: "Docs" }, { href: brand.links.paper, label: copy.whitepaper.title },
    ],
  },
];
/** True on the page itself and on pages below it. Sessions belong to the explorer. */
export const isAt = (path: string, href: string) => path === href || path.startsWith(`${href}/`) || (href === "/explorer" && path.startsWith("/sessions/"));
