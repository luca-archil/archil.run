/**
 * Compatibility sweep: warm each repo as a serverless disk, then run its tour end to end (scripts/tour-e2e.ts).
 * Finds generic gaps (install, detection, tour commands) across many repos. Disks are created through the normal
 * ownership-checked path; remove them afterwards with --cleanup (POST /internal/serverless/retire per repo).
 *
 * Usage: npx tsx --env-file=.env scripts/sweep.ts [--out file.json] [--concurrency 3] owner/repo ...
 *        npx tsx --env-file=.env scripts/sweep.ts --cleanup owner/repo ...
 */
import "dotenv/config";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const base = process.env.ORCHESTRATOR_URL ?? "http://localhost:8787";
const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const cleanup = args.includes("--cleanup") ? (args.splice(args.indexOf("--cleanup"), 1), true) : false;
const out = opt("--out") ?? "sweep.json";
const concurrency = Number(opt("--concurrency") ?? 3);
const repos = args.filter((a) => a.includes("/"));
const headers = { "content-type": "application/json", "x-orchestrator-secret": process.env.ORCHESTRATOR_SECRET! };

async function post(path: string, body: unknown) {
  const r = await fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
  return r.json() as Promise<any>;
}

if (cleanup) {
  for (const repo of repos) console.log(repo, JSON.stringify(await post("/internal/serverless/retire", { repo })));
  process.exit(0);
}

interface Result {
  repo: string;
  warm: { status: string; ms: number; stack?: string; installOk?: boolean; packages?: number; error?: string; failedStep?: unknown };
  tour?: { source?: string; passed: number; failed: number; skipped: number; lines: string[]; ms: number };
}
const results: Result[] = [];

function runTour(repo: string): Promise<Result["tour"]> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const p = spawn("npx", ["tsx", "--env-file=.env", "scripts/tour-e2e.ts", repo, "--serverless"], { stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    p.stdout.on("data", (d) => (text += d));
    p.stderr.on("data", (d) => (text += d));
    const kill = setTimeout(() => p.kill("SIGKILL"), 15 * 60_000);
    p.on("close", () => {
      clearTimeout(kill);
      // The summary is printed last, after a blank line: ✓ / ✗ (with indented diagnosis) / ↷ lines.
      const summary = text.slice(text.lastIndexOf("\n\n") + 2).split("\n");
      const lines = summary.filter((l) => /^[✓✗↷]|^ {4}/.test(l));
      resolve({
        source: /tour \((\w+)\)/.exec(text)?.[1],
        passed: lines.filter((l) => l.startsWith("✓")).length,
        failed: lines.filter((l) => l.startsWith("✗")).length,
        skipped: lines.filter((l) => l.startsWith("↷")).length,
        lines: lines.length ? lines : text.trim().split("\n").slice(-15),
        ms: Math.round(performance.now() - t0),
      });
    });
  });
}

async function one(repo: string) {
  const t0 = performance.now();
  const w = await post("/internal/warmup", { repo, mode: "serverless" }).catch((e) => ({ status: "failed", error: String(e) }));
  const m = w.manifest ?? {};
  const r: Result = {
    repo,
    warm: {
      status: w.status,
      ms: Math.round(performance.now() - t0),
      stack: m.stack,
      installOk: m.installOk,
      packages: m.packageCount,
      error: w.error,
      failedStep: (w.steps ?? []).find((s: { status: string }) => s.status === "failed"),
    },
  };
  console.log(`[warm] ${repo}: ${w.status}${w.already ? " (already)" : ""} ${m.stack ?? ""} installOk=${m.installOk} ${w.error ?? ""}`);
  if (w.status === "ready") {
    r.tour = await runTour(repo);
    console.log(`[tour] ${repo}: ${r.tour!.passed} passed, ${r.tour!.failed} failed, ${r.tour!.skipped} skipped (${r.tour!.source})`);
  }
  results.push(r);
  writeFileSync(out, JSON.stringify(results, null, 2));
}

const queue = [...repos];
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (queue.length) await one(queue.shift()!);
  }),
);
console.log(`\nwrote ${out}: ${results.length} repos`);
