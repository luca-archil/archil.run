import { connection } from "next/server";
import { Suspense } from "react";
import Link from "next/link";
import { Cpu, Server } from "lucide-react";
import { getCompare } from "@/lib/data";
import type { Compare } from "@/lib/types";
import { fmtMs, fmtNum } from "@/lib/format";

export const metadata = { title: "Serverless vs a sandbox · archil.run" };

type Winner = "serverless" | "machine" | "tie";
interface Row {
  label: string;
  serverless: React.ReactNode;
  machine: React.ReactNode;
  winner: Winner;
  note?: string;
}

/** A live median when we have samples, else our earlier benchmark (labelled as such). */
function live(ms: number | null, n: number, bench: string) {
  if (ms != null && n > 0)
    return (
      <>
        <span className="font-mono text-fg">{fmtMs(ms)}</span>
        <span className="ml-1.5 text-[11px] text-faint">median of {fmtNum(n)}</span>
      </>
    );
  return (
    <>
      <span className="font-mono text-fg">{bench}</span>
      <span className="ml-1.5 text-[11px] text-faint">benchmark</span>
    </>
  );
}

/** A long-running sandbox: measured on archil.run before it went serverless-only (2 vCPU / 4 GiB, Dec 2026). */
const SANDBOX_HOURLY = 2 * 0.055 + 4 * 0.02;

function rows(c: Compare | null): Row[] {
  const s = c;
  const hour = SANDBOX_HOURLY;
  return [
    {
      label: "Time to a terminal",
      serverless: live(s?.medianWarmPromptMs ?? null, s?.warmSamples ?? 0, "80–94 ms"),
      machine: live(null, 0, "~1.2 s"),
      winner: "serverless",
      note: "Serverless only creates your scratch disk. Full machine boots a VM from a snapshot image and mounts the repo disk.",
    },
    {
      label: "First-time setup for a repo",
      serverless: live(s?.medianWarmupMs ?? null, s?.warmupSamples ?? 0, "~15 s"),
      machine: "The same warm-up: a sandbox can mount the same disk",
      winner: "tie",
      note: "Clone and install happen once, onto the repo's Archil disk. Any compute can use it right after.",
    },
    {
      label: "Overhead on every command",
      serverless: (
        <>
          {live(s?.medianVmStartMs ?? null, s?.vmStartSamples ?? 0, "~230 ms")}
          <span className="block text-[11px] text-faint">VM start, plus ~0.2 s to restore and save your changes</span>
        </>
      ),
      machine: <span className="font-mono text-fg">~0 ms</span>,
      winner: "machine",
      note: "A running shell answers instantly. Serverless boots a fresh VM for each command.",
    },
    {
      label: "Dev servers and open ports",
      serverless: "No: nothing keeps running between commands",
      machine: "Yes: the sandbox stays up and can expose ports",
      winner: "machine",
    },
    {
      label: "Background jobs, tab completion, REPL across commands",
      serverless: "No: each command is its own VM (a REPL works inside one command)",
      machine: "Yes: one long-lived shell",
      winner: "machine",
    },
    {
      label: "Longest single command",
      serverless: "5 minutes",
      machine: `${Math.round((c?.sessionCapSec ?? 1800) / 60)} minutes (the session cap)`,
      winner: "machine",
    },
    {
      label: "Cost while you use it",
      serverless: (
        <>
          <span className="font-mono text-fg">${(c?.usdPerExec ?? 0.00005).toFixed(5)}</span> per command
          <span className="block text-[11px] text-faint">a full 8-command tour is about $0.0004</span>
        </>
      ),
      machine: (
        <>
          <span className="font-mono text-fg">${hour.toFixed(2)}</span> per hour
          <span className="block text-[11px] text-faint">
            2 vCPU / 4 GiB, billed while the sandbox runs
          </span>
        </>
      ),
      winner: "serverless",
      note: "List prices. Serverless bills per call; the serverless price is from Archil's docs index and still to be confirmed.",
    },
    {
      label: "Cost while you read the code",
      serverless: "$0: no VM exists between commands",
      machine: "The sandbox keeps running until you leave",
      winner: "serverless",
    },
    {
      label: "Many visitors at once",
      serverless: "No machine per visitor: 20 parallel commands started in 1.2 s",
      machine: "One sandbox each, so a cap and a queue",
      winner: "serverless",
    },
    {
      label: "Where the repo lives",
      serverless: "One named Archil disk, mounted read-only into every VM",
      machine: "The same disk, mounted read-only into the sandbox",
      winner: "tie",
      note: "The repo lives on one named Archil disk (visible on the console's Disks page). Only the compute differs.",
    },
    {
      label: "Isolation",
      serverless: "Fresh VM per command; repo disk read-only even to root; your own scratch disk",
      machine: "Your own VM for the session; repo disk read-only even to root",
      winner: "tie",
    },
    {
      label: "Your edits",
      serverless: "Saved to your scratch disk after each command; deleted when you leave",
      machine: "In a layer inside the sandbox; deleted when you leave",
      winner: "tie",
    },
  ];
}

export default function ComparePage() {
  return (
    <main className="mx-auto max-w-5xl px-5 py-14">
      <h1 className="text-3xl font-semibold tracking-tight text-fg">Why serverless?</h1>
      <p className="mt-3 max-w-2xl text-dim">
        archil.run runs every command in a fresh VM with the repo&apos;s Archil disk attached: <strong className="font-medium text-stone-200">serverless</strong>.
        The alternative is a <strong className="font-medium text-stone-200">long-running sandbox</strong> per visitor with the same disk mounted. archil.run ran both
        before settling on serverless; here is how they compare. Numbers marked &ldquo;median&rdquo; come from real sessions; the rest are our benchmarks.
      </p>
      <Suspense fallback={<div className="mt-10 h-96 animate-pulse rounded-lg bg-card/40" />}>
        <Table />
      </Suspense>
      <div className="mt-12 grid gap-4 sm:grid-cols-2">
        <Pick
          Icon={Cpu}
          title="Serverless is better for"
          items={["Reading code, running tests and scripts", "Lots of visitors with short sessions", "Paying nothing while people think", "Showing what an Archil disk is"]}
        />
        <Pick
          Icon={Server}
          title="A sandbox is better for"
          items={["Dev servers and anything with a port", "Commands longer than 5 minutes", "Background processes and watch mode", "Tab completion and a snappy shell"]}
        />
      </div>
      <p className="mt-10 text-sm text-faint">
        Both run on the same idea: the repo lives on a named Archil disk, and compute comes and goes.{" "}
        <Link href="/" className="text-run hover:underline">
          Try a repo
        </Link>
      </p>
    </main>
  );
}

async function Table() {
  await connection();
  const c = await getCompare().catch(() => null);
  return (
    <div className="mt-10 overflow-x-auto rounded-lg border border-line">
      <table className="w-full min-w-[720px] border-collapse text-left text-sm">
        <thead>
          <tr className="border-b border-line bg-card/60 text-xs uppercase tracking-wider text-dim">
            <th scope="col" className="w-[26%] px-4 py-3 font-medium"></th>
            <th scope="col" className="px-4 py-3 font-medium">
              <span className="inline-flex items-center gap-1.5">
                <Cpu className="size-3.5 text-run" aria-hidden /> Serverless
              </span>
            </th>
            <th scope="col" className="px-4 py-3 font-medium">
              <span className="inline-flex items-center gap-1.5">
                <Server className="size-3.5 text-disk" aria-hidden /> Long-running sandbox
              </span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows(c).map((r) => (
            <tr key={r.label} className="border-b border-line/60 align-top last:border-0">
              <th scope="row" className="px-4 py-3.5 font-medium text-stone-200">
                {r.label}
                {r.note && <span className="mt-1 block text-[12px] font-normal leading-snug text-faint">{r.note}</span>}
              </th>
              <Cell winner={r.winner === "serverless"}>{r.serverless}</Cell>
              <Cell winner={r.winner === "machine"}>{r.machine}</Cell>
            </tr>
          ))}
        </tbody>
      </table>
      {!c && <p className="border-t border-line px-4 py-2 text-xs text-faint">Live numbers unavailable: showing benchmarks only.</p>}
    </div>
  );
}

function Cell({ winner, children }: { winner: boolean; children: React.ReactNode }) {
  return (
    <td className={`px-4 py-3.5 leading-snug ${winner ? "bg-run-soft text-stone-200" : "text-dim"}`}>
      {children}
      {winner && <span className="sr-only"> (better)</span>}
    </td>
  );
}

function Pick({ Icon, title, items }: { Icon: typeof Cpu; title: string; items: string[] }) {
  return (
    <div className="rounded-lg border border-line bg-card/40 p-5">
      <h2 className="flex items-center gap-2 text-sm font-medium text-fg">
        <Icon className="size-4 text-run" aria-hidden /> {title}
      </h2>
      <ul className="mt-3 space-y-1.5 text-sm text-dim">
        {items.map((i) => (
          <li key={i}>· {i}</li>
        ))}
      </ul>
    </div>
  );
}
