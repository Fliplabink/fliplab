import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import type { CSSProperties, ReactNode } from "react";
import { brand } from "@/config/brand";
import { copy } from "@/config/copy";
import { env } from "@/lib/env";
import "./globals.css";

const ui = localFont({ src: "../fonts/hanken-grotesk-latin-wght-normal.woff2", weight: "100 900", variable: "--font-ui", display: "swap", fallback: ["ui-sans-serif", "system-ui", "sans-serif"] });
const mono = localFont({
  src: "../fonts/geist-mono-latin-wght-normal.woff2",
  weight: "100 900",
  variable: "--font-code",
  display: "swap",
  preload: false,
  fallback: ["ui-monospace", "Menlo", "Consolas", "monospace"],
});

const site = brand.domain || "http://localhost:3000";
export const metadata: Metadata = {
  metadataBase: new URL(site),
  title: { default: `${brand.name}: ${brand.tagline}`, template: `%s | ${brand.name}` },
  description: copy.meta.description,
  applicationName: brand.name,
  icons: { icon: brand.logo.icon, apple: brand.logo.apple },
  openGraph: { type: "website", siteName: brand.name, title: brand.name, description: brand.tagline, images: [{ url: brand.logo.og, width: 1200, height: 630, alt: `${brand.name} logo` }] },
  twitter: { card: "summary_large_image", title: brand.name, description: brand.tagline, images: [brand.logo.og] },
};
export const viewport: Viewport = { themeColor: brand.theme.bg, colorScheme: "dark", width: "device-width", initialScale: 1 };

const { fonts: _fonts, ...colors } = brand.theme;
const tokens = Object.fromEntries(Object.entries(colors).map(([k, v]) => [`--brand-${k}`, v])) as CSSProperties;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${ui.variable} ${mono.variable}`} style={tokens}>
      <body className="min-h-dvh">
        <a href="#main" className="sr-only z-50 rounded-full bg-accent px-4 py-2 text-bg focus:not-sr-only focus:fixed focus:top-3 focus:left-3">
          Skip to content
        </a>
        {env.demo && (
          <aside aria-label="Demo notice" className="border-b border-line bg-panel px-5 py-2 text-xs sm:px-8">
            <strong className="text-accent">Demo.</strong> {copy.demoBanner}
          </aside>
        )}
        {children}
      </body>
    </html>
  );
}
