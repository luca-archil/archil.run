import type { Metadata } from "next";
import { Geist, JetBrains_Mono } from "next/font/google";
import Link from "next/link";
import { Suspense } from "react";
import { UserMenu } from "@/components/UserMenu";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const mono = JetBrains_Mono({ variable: "--font-jetbrains-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "archil.run: any GitHub repo, live in a second",
  description: "Paste a public GitHub repo and get a terminal with the code cloned and dependencies installed. Powered by Archil.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${geistSans.variable} ${mono.variable} h-full antialiased`}>
      <body className="min-h-full bg-bg font-sans text-slate-200">
        <header className="flex h-14 items-center gap-6 border-b border-line px-5">
          <Link href="/" className="font-mono text-sm font-semibold text-white">
            archil<span className="text-run">.run</span>
          </Link>
          <nav className="flex gap-4 text-sm text-dim">
            <Link href="/stats" className="hover:text-fg transition-colors">
              Stats
            </Link>
            <Link href="/compare" className="hover:text-fg transition-colors">
              Compare modes
            </Link>
          </nav>
          <div className="ml-auto flex items-center gap-5">
            <a href="https://archil.com" target="_blank" rel="noreferrer" className="hidden text-xs text-zinc-500 hover:text-zinc-300 sm:inline">
              powered by Archil
            </a>
            <Suspense fallback={null}>
              <UserMenu />
            </Suspense>
          </div>
        </header>
        {children}
      </body>
    </html>
  );
}
