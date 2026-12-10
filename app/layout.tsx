import type { Metadata } from "next";
import { Geist, JetBrains_Mono } from "next/font/google";
import Link from "next/link";
import { Suspense } from "react";
import { ArchilWordmark } from "@/components/ArchilLogo";
import { RunLogo } from "@/components/RunLogo";
import { UserMenu } from "@/components/UserMenu";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const mono = JetBrains_Mono({
  variable: "--font-jetbrains-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "archil.run: any GitHub repo, live in a second",
  description:
    "Paste a public GitHub repo and get a terminal with the code cloned and dependencies installed. Powered by Archil.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${mono.variable} h-full antialiased`}
    >
      <body className="flex min-h-full flex-col bg-bg font-sans text-stone-200">
        <header className="flex h-14 items-center gap-6 border-b border-line px-5">
          <Link
            href="/"
            className="flex items-center gap-2 font-mono text-sm font-semibold text-cream"
          >
            <RunLogo size={22} className="size-[22px] rounded-[3px]" />
            <span>
              archil<span className="text-run">.run</span>
            </span>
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
            <a
              href="https://archil.com"
              target="_blank"
              rel="noreferrer"
              className="hidden items-center gap-2 text-xs text-faint transition-colors hover:text-cream sm:flex"
            >
              powered by <ArchilWordmark className="h-4 w-auto" />
            </a>
            <Suspense fallback={null}>
              <UserMenu />
            </Suspense>
          </div>
        </header>
        <div className="flex flex-1 flex-col">{children}</div>
      </body>
    </html>
  );
}
