export const brand = {
  name: "Fliplab",
  shortName: "Fliplab",
  token: {
    name: "Fliplab",
    symbol: "FLIP",
    ticker: "$FLIP",
    early: "tFLIP", // what early miners mine before our own network starts
    decimals: 18,
    address: "", // filled from deployments/<chainId>.json at build
  },
  tagline: "The token your AI agent spends on compute.",
  cli: { command: "infer" },
  domain: process.env.NEXT_PUBLIC_SITE_URL ?? "",
  links: { x: "https://x.com/fliplabink", github: "https://github.com/Fliplabink/fliplab", docs: "/docs", paper: "/whitepaper", paperPdf: "/fliplab-whitepaper.pdf" },
  logo: { mark: "/brand/mark.svg", icon: "/brand/icon.svg", apple: "/brand/apple-icon.png", image: "/brand/logo.png", og: "/brand/og.png" },
  theme: {
    bg: "#030602",
    fg: "#E4E6E1",
    accent: "#83EE68",
    muted: "#A6AAA3",
    panel: "#10130F",
    danger: "#FF7B6B",
    ok: "#5FD69A",
    fonts: { mono: "Geist Mono", ui: "Hanken Grotesk" },
  },
  audit: { reportUrl: null as string | null },
} as const;
