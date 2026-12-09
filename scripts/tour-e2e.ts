/**
 * Tour end-to-end: opens a session, waits for the tour, runs each step's suggested command and checks
 * that the step completes from real events; then fetches a diff and the install log, and ends.
 * Usage: npm run tour:e2e -- <owner/repo>
 */
import "dotenv/config";
import WebSocket from "ws";

const base = process.env.ORCHESTRATOR_URL ?? "http://localhost:8787";
const repo = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "expressjs/cors";
const mode = process.argv.includes("--serverless") ? "serverless" : "machine";

interface Step { id: string; title: string; command?: string; check: { kind: string } }

const res = await fetch(`${base}/internal/sessions`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-orchestrator-secret": process.env.ORCHESTRATOR_SECRET! },
  body: JSON.stringify({ repo, user: "system:e2e", cols: 120, rows: 30, mode }),
});
const body = await res.json();
if (!res.ok) throw new Error(`start failed: ${res.status} ${JSON.stringify(body)}`);
const ws = new WebSocket(`${base.replace(/^http/, "ws")}/ws/sessions/${body.sessionId}?token=${encodeURIComponent(body.token)}`);

let steps: Step[] = [];
const done = new Set<string>();
let prompt = false;
let lastCmdAt = 0;
let changed: { status: string; path: string }[] = [];
const results: string[] = [];
let failures = 0;
let term = ""; // terminal output since the current step's command was sent (for failure diagnosis)
const tail = () => term.replace(/\x1b\][^\x07]*\x07/g, "").replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\r/g, "").trim().split("\n").slice(-12).join("\n      ");

function next() {
  const step = steps.find((s) => !done.has(s.id));
  if (!step) {
    if (changed[0]) ws.send(JSON.stringify({ t: "diff", path: changed[0].path, req: 1 }));
    else ws.send(JSON.stringify({ t: "peek", what: "install_log" }));
    return;
  }
  if (!step.command) return; // waits for its event (prompt / file change)
  console.log(`  → [${step.id}] ${step.command}`);
  lastCmdAt = performance.now();
  term = "";
  ws.send(JSON.stringify({ t: "in", d: step.command + "\r" }));
  // A step whose check doesn't pass (repo-specific command failed) is skipped after a timeout.
  const id = step.id;
  const fail = (why: string) => {
    if (done.has(id) || failed.has(id)) return;
    failed.add(id);
    failures++;
    results.push(`✗ ${id}: ${why}, skipping\n    $ ${step.command}\n      ${tail()}`);
    ws.send(JSON.stringify({ t: "skip", step: id }));
  };
  pending = (ec) => setTimeout(() => fail(`finished (exit ${ec}) without completing the step`), 1500);
  setTimeout(() => fail("not completed in 120 s"), 120_000);
}
const failed = new Set<string>();
let pending: ((exitCode: number) => void) | null = null;

await new Promise<void>((resolve, reject) => {
  ws.on("error", reject);
  ws.on("message", (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.t === "out") term += m.d;
    if (m.t === "diff") {
      console.log(`  diff ${m.path} (${m.status}):`, m.error ?? `${m.text.length} bytes\n${m.text.slice(0, 400)}`);
      ws.send(JSON.stringify({ t: "peek", what: "install_log" }));
      return;
    }
    if (m.t === "peek") {
      console.log(`  install log:`, m.error ?? `${m.text.length} bytes, tail: ${JSON.stringify(m.text.slice(-160))}`);
      ws.send(JSON.stringify({ t: "end" }));
      return;
    }
    if (m.t !== "ev") return;
    const e = m.e;
    switch (e.type) {
      case "tour_ready":
        steps = e.tour.steps;
        console.log(`tour (${e.tour.source}): ${e.tour.summary}`);
        for (const s of steps) console.log(`  · ${s.id}: ${s.title} [${s.check.kind}]${s.command ? `  $ ${s.command}` : ""}`);
        if (prompt) next();
        break;
      case "prompt_ready":
        prompt = true;
        console.log(`prompt ${e.ms} ms`);
        if (steps.length) next();
        break;
      case "command_finished":
        pending?.(e.exit_code);
        pending = null;
        break;
      case "step_completed":
        done.add(e.step);
        results.push(`${e.skipped ? "↷" : "✓"} ${e.step} (${e.done}/${e.total})`);
        console.log(`  ${e.skipped ? "↷ skipped" : "✓ completed"} ${e.step}`);
        if (steps.length && prompt) setTimeout(next, 200);
        break;
      case "disk_stats":
        changed = e.changed ?? [];
        if (lastCmdAt) console.log(`  disk_stats +${Math.round(performance.now() - lastCmdAt)} ms after cmd: ${e.changed_files} changed, live_forks=${e.live_forks}`, changed.slice(0, 3));
        break;
      case "vm_finished":
        console.log(`  vm #${e.n} (${e.kind}) exit ${e.exit_code} · start ${e.start_ms ?? "-"} ms · total ${e.total_ms} ms · ${e.vms} VMs, ≈$${e.est_usd}`);
        break;
      case "disk_created":
      case "disk_attached":
      case "disk_deleted":
        console.log(`${e.type}: ${e.role} ${e.disk ?? ""} ${e.ms != null ? e.ms + " ms" : ""}`);
        break;
      case "disk_tree":
        console.log(`disk_tree: ${e.entries.length} entries, ${(e.total_bytes / 1e6).toFixed(1)} MB; top:`, e.entries.slice(0, 4).map((x: { name: string; bytes: number; files: number }) => `${x.name} ${(x.bytes / 1e6).toFixed(1)}MB/${x.files}f`).join(", "));
        break;
      case "session_ended":
        if (e.vms != null) console.log(`session: ${e.vms} VMs, ${e.vm_ms} ms of VM time, ≈$${e.est_usd}`);
        resolve();
        break;
      case "error":
        reject(new Error(e.message));
    }
  });
});
ws.close();
console.log("\n" + results.join("\n"));
process.exit(failures ? 1 : 0);
