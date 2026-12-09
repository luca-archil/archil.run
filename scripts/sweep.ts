/**
 * Compatibility sweep: set each repo up on its Archil disk, then run its tour end to end (scripts/tour-e2e.ts, against
 * the app at APP_URL). Finds generic gaps (install, detection, tour commands) across many repos. Disks are created through
 * the normal ownership-checked path. --cleanup retires each repo's disk; it's deleted (ownership-checked) once no live
 * session mounts it.
 *
 * Usage: npm run sweep -- [--out file.json] [--concurrency 3] owner/repo ...
 *        npm run sweep -- --cleanup owner/repo ...
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { parseRepo } from "../src/core/github";
import { store } from "../src/core/store";
import { gcRetiredDisks, warmupDisk, type DiskWarmupStep } from "../src/core/serverless/warmup";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const cleanup = args.includes("--cleanup") ? (args.splice(args.indexOf("--cleanup"), 1), true) : false;
const out = opt("--out") ?? "sweep.json";
const concurrency = Number(opt("--concurrency") ?? 3);
const repos = args.filter((a) => a.includes("/"));
if (cleanup) {
  for (const repo of repos) {
    const key = parseRepo(repo).key;
    const s = await store.getRepoDisk(key);
    if (!s?.diskId) {
      console.log(repo, "no disk recorded");
      continue;
    }
    await store.putRepoDisk(key, { status: "failed", error: "Removed; open it again to set it up.", retiredDisks: [...(s.retiredDisks ?? []), s.diskId] });
    console.log(repo, `retired ${s.diskName}`);
  }
  const inUse = new Set((await store.listLive()).map((l) => l.repoDiskId));
  console.log(`deleted ${await gcRetiredDisks(inUse)} disk(s); disks still mounted by a live session are deleted by the next sweep`);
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
    const p = spawn("npx", ["tsx", "scripts/tour-e2e.ts", repo], { stdio: ["ignore", "pipe", "pipe"] });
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
  const steps: DiskWarmupStep[] = [];
  const ref = parseRepo(repo);
  const existing = await store.getRepoDisk(ref.key);
  const w: any =
    existing?.status === "ready"
      ? { status: "ready", already: true, manifest: existing.manifest }
      : await warmupDisk(ref, { gallery: true, onStep: (s) => steps.push(s) }).then(
          (rec) => ({ status: rec.status, manifest: rec.manifest, steps }),
          (e) => ({ status: "failed", error: (e as Error).message, steps }),
        );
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
