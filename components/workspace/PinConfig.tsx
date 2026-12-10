"use client";

import { Check, ChevronDown, Copy, FileCode2 } from "lucide-react";
import { useState } from "react";

/**
 * For a repo's maintainers: this setup worked, so commit it as .archil.json and archil.run will use it as-is (no
 * guessing, no Claude call). `compact` is the one-line version under "Open terminal".
 */
export function PinConfig({ config, compact }: { config: string; compact?: boolean }) {
  const [open, setOpen] = useState(!compact);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(config).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  if (compact && !open)
    return (
      <button onClick={() => setOpen(true)} className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-faint transition-colors hover:text-fg">
        <FileCode2 className="size-3.5" aria-hidden />
        Maintain this repo? Pin this setup as <code className="font-mono text-dim">.archil.json</code>
        <ChevronDown className="size-3.5" aria-hidden />
      </button>
    );

  return (
    <div className="w-full rounded-lg border border-line bg-bg/60 p-3 text-left">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1 text-xs leading-relaxed text-dim">
          <p className="font-medium text-fg">Pin this setup to your repo</p>
          <p className="mt-1">
            This setup worked. If you maintain this repo, commit this file as <code className="font-mono text-cream">.archil.json</code> in the repo root:
            archil.run will then follow it every time instead of working the setup out again. Edit it freely, e.g. to choose the tour steps.
          </p>
        </div>
        <button
          onClick={() => void copy()}
          className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-line px-2.5 text-xs text-stone-300 transition-colors hover:border-disk/50 hover:text-fg"
        >
          {copied ? <Check className="size-3.5 text-run" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="thin-scroll mt-2.5 max-h-48 overflow-auto rounded-md bg-ink p-2.5 font-mono text-[11px] leading-relaxed text-stone-300">{config}</pre>
      {compact && (
        <button onClick={() => setOpen(false)} className="mt-2 cursor-pointer text-xs text-faint hover:text-fg">
          Hide
        </button>
      )}
    </div>
  );
}
