import { brand } from "./brand";
import { onOwnChain } from "./phase.ts";

const t = brand.token.ticker;

const own = `${brand.name} Chain`;
/** Where the marketplace runs in this build. */
const here = onOwnChain ? own : "Robinhood Chain";

/** Long copy for the landing page and the shell. Docs pages live in src/content/docs. */
export const copy = {
  meta: {
    description: `Pay GPU miners in ${t} to run open-weight AI models on ${here}. Work leaves fingerprints and a signed transcript that can be challenged.`,
  },
  swap: {
    description: `Trade ${t} for ETH from your own wallet, in the token's market on Pons and Uniswap.`,
    notes: [
      `Other tokens use the same ticker. Only the contract address shown on this page is ${t}.`,
      "The market runs on Pons and Uniswap contracts, which this project does not control. The trading fee goes to Pons and to the token's creator. This page adds no fee of its own.",
      "The price can fall as well as rise, and a small market moves a lot on one trade. You may not get back what you paid.",
    ],
    slippage: "The trade is cancelled if the price moves against you by more than this.",
    sellPool: "Selling takes up to three wallet requests: allow Uniswap's Permit2 contract to take this amount, sign a permission for the router, then the trade.",
    sellCurve: "Selling takes up to two wallet requests: allow the curve to take this amount, then the trade.",
    noQuote: "No price for this amount right now. Try a smaller one.",
    notYet: { title: `${t} is not on sale yet`, body: `The contract address will be published here when it launches. Until then, any token with this name or ticker is not ours.` },
    moving: { title: "The market is moving to its Uniswap pool", body: "The opening curve has sold out. Trading comes back when Pons creates the pool, usually within a minute." },
    elsewhere: { title: "Trading is not available on this page", body: "The token's market could not be found where this page trades. Do not send funds to an address someone gives you instead." },
  },
  bridge: {
    title: "Bridge",
    description: onOwnChain
      ? `Move ${t} between Robinhood Chain, where it is traded, and ${own}, where it is the coin of the network. Ten tokens there are one coin here.`
      : `Later, ${t} can be moved from Robinhood Chain to ${own}, a network of our own that has not started. Ten tokens will become one coin. Moving is a choice.`,
    same: "It goes to the same address on the other network.",
    sameSwap: `You get one coin on ${own} for every ten tokens, at this address, in its first block.`,
    notYet: {
      title: "The bridge is not open yet",
      body: [
        `${t} launches on Robinhood Chain first. Later you can lock it here and receive one coin for every ten tokens when ${own} starts.`,
        "The total shrinks in the same way, from 1 billion to 100 million, so your share of it is the same on that day.",
        "The vault address will be published on this page only.",
      ],
    },
    starting: { title: `${own} is starting`, body: "The list of locks is final and goes into the first block. Moving in both directions opens once the network runs." },
    late: { title: "The deadline has passed", body: "The vault did not open in time and never can. Take your locks back below." },
    paused: "Payouts on Robinhood Chain are paused until",
    notes: [
      "The rate is fixed in the vault's code: ten tokens are one coin, in both directions. A smaller number of coins is not a loss, and it is not a gain.",
      `The bridge is run by the validators of ${own}. More than two thirds of their voting power has to sign every transfer. If that many were dishonest or hacked, they could take what the vault holds, up to the daily limit each day.`,
      "In the beginning there are only a few validators. A guardian key can stop payouts for three days at a time. It cannot take anything.",
      "A transfer takes about 20 minutes from Robinhood Chain, because its blocks have to be final first, and less than a minute the other way. Transfers above the day's limit wait.",
      "Use a normal wallet, whose address is yours on both networks. Do not send from an exchange, and do not use a contract wallet.",
      `Coins created as rewards on ${own} have no token behind them. Only as much can leave as has come in, so at times leaving may have to wait.`,
    ],
  },
  demoBanner: "This runs on a test network with demo miners. They are not real GPU providers, and the tokens have no value.",
  notAudited: "No third party has audited these contracts.",
  landing: {
    announce: {
      before: `${t} is not on sale yet.`,
      after: `${t} is live. Check the contract address before you trade.`,
      notStarted: "Nobody can buy compute or mine yet.",
      details: "Details",
      link: "Open the swap page",
    },
    hero: { lead: "The token your AI agent", accent: "spends on compute" },
    lede: `Pay GPU miners in ${t} to run open-weight AI models. Every job leaves a record that can be checked and challenged.`,
    actions: { app: "Launch app", miner: "Run a miner", docs: "Docs", paper: "Whitepaper", x: "Follow on X" },
    live: { miners: "active miners", demo: "of them demo", settled: "sessions and channels settled", audits: "audits recorded" },
    how: {
      title: "How it works",
      steps: [
        { name: "Request", body: `Name a model and lock the fee in ${t}.` },
        { name: "Run", body: "A miner runs those exact weights on its own GPU." },
        { name: "Sign", body: "Both sides sign the transcript. Its hash goes on-chain." },
        { name: "Settle", body: "The miner gets {miner}, held for {window} in case someone disputes the work." },
      ],
      link: "Follow a job from start to finish",
    },
    uses: {
      title: "Three ways to use it",
      list: [
        { name: "Buy answers", body: "Pick an open-weight model and pay per answer. The gateway speaks the OpenAI and Anthropic formats.", link: "For agents", href: "/docs/agents" },
        { name: "Run a GPU", body: `Serve a model at your own prices and receive {miner} of each fee in ${t}. You need a stake, and customers are not promised.`, link: "For miners", href: "/docs/miners" },
        { name: "Give an agent a budget", body: "Hand a coding agent its own key with a spending limit. Your main key stays with you.", link: "Command line", href: "/docs/cli" },
      ],
    },
    measured: {
      title: "What the check notices",
      intro: "48 answers from one RTX 3090, checked on another machine on 23 December 2026. How many passed:",
      of: 48,
      rows: [
        { name: "The right model", passed: 48 },
        { name: "The base version of that model", passed: 0 },
        { name: "The right model, cut to 4 bits", passed: 0 },
        { name: "The right model, cut to 8 bits", passed: 46 },
      ],
      note: "The last line is a known gap: the check mostly misses 8-bit copies.",
      link: "How verification works",
    },
    verify: {
      title: "Checked, with something to lose",
      lead: "About one job in {n} is drawn and partly run again. A miner that is proven to have cheated loses its whole stake.",
      limits: "One cheated answer can still slip past, and an honest answer can still be wrong. Until three independent verifiers join, our own key decides disputes.",
      caption: "One dot in {n} is green.",
      link: "Read the trust model",
    },
    roadmap: onOwnChain
      ? {
          title: "Two networks, one token",
          now: {
            label: "Trading", title: "Robinhood Chain",
            points: [`${t} launched there with a fixed supply and is traded there.`, "A bridge connects the two networks, in both directions."],
          },
          next: {
            label: "Compute", title: own,
            points: ["Ten tokens become one coin.", "Miners are paid by their customers, and new coins are shared out each day for settled work.", "Validators make the blocks and sign for the bridge."],
          },
        }
      : {
          title: "First the market, then our own network",
          now: {
            label: "First", title: "Robinhood Chain",
            points: ["The marketplace opens here first.", "Miners are paid by their customers. They get {miner} of each fee."],
          },
          next: {
            label: "Next", title: "Mainnet coming soon",
            points: [`${own}, a network of our own.`, "Ten tokens become one coin, and daily rewards for settled work start.", "No date yet. The whitepaper says what is still missing."],
          },
        },
    close: {
      open: { lead: "Run your first session", accent: "with a small amount" },
      soon: { lead: "Read it now,", accent: "use it when it opens" },
    },
    footer: "No third party has audited these contracts. Use small amounts, or none.",
  },
  whitepaper: {
    title: "Whitepaper",
    description: `${own}: how jobs are checked, how the coin and the bridge work, the risks, and what is still missing.`,
    download: "Download Whitepaper (PDF)",
  },
  /** The app before the contracts exist. One line per page: what it will be for. */
  notOpen: {
    title: onOwnChain ? `${own} has not started yet` : "The marketplace is not open yet",
    body: onOwnChain ? "Nobody can buy compute or mine until it makes its first block." : "Nobody can buy compute or mine until its contracts are on Robinhood Chain.",
    meanwhile: {
      title: "Read in the meantime",
      links: [
        { name: "How it works", body: "One job, from the payment to the settlement.", href: "/docs/how-it-works" },
        { name: "For miners", body: "What you need, the stake, and what you risk.", href: "/docs/miners" },
        { name: "Trust model", body: "Who can do what, and what limits them.", href: "/docs/trust" },
        { name: "Verification", body: "How samples are drawn and what they miss.", href: "/docs/verification" },
      ],
    },
    pages: {
      "/app": "Your balance and your work will show here.",
      "/inference": "Here you will pick a model, pay a miner and get an answer with a signed record.",
      "/miners": "Here you will see who serves which model, at what price and with how much stake.",
      "/miner": "Here you will register a GPU, stake, set your prices and withdraw your fees.",
      "/rewards": onOwnChain ? "Here you will claim your part of the new coins." : `Miners are paid by their customers first. Daily rewards start later, on ${own}.`,
      "/stake": onOwnChain ? `Here you will stake ${t} for a part of the new coins.` : `Here you will stake ${t}. Staking pays nothing until daily rewards start on ${own}.`,
      "/units": "Here you will buy capacity from a miner ahead of time.",
      "/market": "Here people and agents will talk and post paid jobs.",
      "/deals": "Here you will lock tokens for someone who claims them with a secret.",
      "/explorer": "Every session, proof, audit and dispute will be listed here.",
      "/disputes": "Here you will challenge work and follow the verdicts.",
    } as Record<string, string>,
  },
  faucet: {
    title: "Faucet",
    body: `Sends test ${t} to your address. Test tokens have no value.`,
  },
  notFound: { title: "There is nothing at this address", body: "The page may have moved, or the link may be missing a character." },
  error: { title: "This page stopped working", body: "Try again. If it keeps happening, the status page shows which services are answering." },
} as const;
