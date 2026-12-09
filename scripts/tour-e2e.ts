/**
 * Tour end-to-end over the web app's HTTP API, as the browser uses it: start a session (streamed), wait for the tour,
 * run each step's command and check the step completes from real events, then a diff, the install log, Ctrl-C
 * and typed input into a running command, and end.
 * Needs the app running locally without GitHub sign-in configured (dev user). Usage: npm run tour:e2e -- <owner/repo>
 */
export {};
const base = process.env.APP_URL ?? "http://localhost:3000";
const repo = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "expressjs/cors";
const [owner, name] = repo.split("/");

interface Step { id: string; title: string; command?: string; check: { kind: string }; interactive?: boolean }
type Ev = { type: string; [k: string]: any };

const strip = (s: string) => s.replace(/\x1b\][^\x07]*\x07/g, "").replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\r/g, "");

/** POST and read an NDJSON stream. */
async function stream(path: string, body: unknown, onLine?: (l: any) => void) {
  const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok || !res.body) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  const evs: Ev[] = [];
  let out = "";
  let error: string | undefined;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const raw = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!raw) continue;
      const l = JSON.parse(raw);
      onLine?.(l);
      if (l.t === "ev") evs.push(l.e);
      else if (l.t === "out") out += l.d;
      else if (l.t === "error") error = l.message;
    }
  }
  return { evs, out, error };
}
const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());

function logEv(e: Ev) {
  if (e.type === "warmup_step" && e.status !== "running") console.log(`  warm-up ${e.step}: ${e.status} ${e.ms ?? ""} ms ${e.detail ?? ""}`);
  else if (e.type === "vm_finished") console.log(`  vm #${e.n} (${e.kind}) exit ${e.exit_code} · start ${e.start_ms ?? "-"} ms · total ${e.total_ms} ms · ${e.vms} VMs, ≈$${e.est_usd}`);
  else if (["disk_created", "disk_attached", "disk_deleted"].includes(e.type)) console.log(`${e.type}: ${e.role} ${e.disk ?? ""} ${e.ms != null ? e.ms + " ms" : ""}`);
  else if (e.type === "prompt_ready") console.log(`prompt ${e.ms} ms`);
  else if (e.type === "error") console.log(`ERROR ${e.message}`);
}

// ---------- start ----------
const t0 = performance.now();
const start = await stream("/api/session", { repo }, (l) => l.t === "ev" && logEv(l.e));
const id = start.evs.find((e) => e.type === "session_started")?.session as string | undefined;
if (!id || !start.evs.some((e) => e.type === "prompt_ready")) throw new Error(`start failed: ${start.error ?? JSON.stringify(start.evs.at(-1))}`);
console.log(`session ${id}, prompt after ${Math.round(performance.now() - t0)} ms (client-side)`);

// ---------- tour ----------
let steps: Step[] = [];
for (let i = 0; i < 60 && !steps.length; i++) {
  const v = await fetch(`${base}/api/repo/${owner}/${name}`).then((r) => r.json());
  if (v.tour) {
    steps = v.tour.steps;
    console.log(`tour (${v.tour.source}): ${v.tour.summary}`);
    for (const s of steps) console.log(`  · ${s.id}: ${s.title} [${s.check.kind}]${s.command ? `  $ ${s.command}` : ""}`);
  } else await new Promise((r) => setTimeout(r, 3000));
}
if (!steps.length) console.log("no tour after 3 minutes; continuing with checks only");

const results: string[] = [];
let failures = 0;
const done = new Set<string>();
let changed: { status: string; path: string }[] = [];
const run = (command: string, onLine?: (l: any) => void) => stream(`/api/session/${id}/run`, { command, cols: 120, rows: 30 }, onLine);

for (const step of steps) {
  if (done.has(step.id) || !step.command) continue;
  console.log(`  → [${step.id}] ${step.command}${step.interactive ? "  (interactive: Ctrl-C after 4 s of output)" : ""}`);
  // An interactive program (game, TUI): let it draw for a few seconds, then quit it like a visitor would.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let drawn = 0;
  const r = await run(step.command, step.interactive ? (l) => {
    if (l.t === "out") drawn += l.d.length;
    if (l.t === "out" && !timer) timer = setTimeout(() => void post(`/api/session/${id}/input`, { d: "\x03" }).then(() => setTimeout(() => void post(`/api/session/${id}/input`, { d: "q\x11\x11\x11" }), 1500)), 4000);
  } : undefined);
  clearTimeout(timer);
  if (step.interactive) console.log(`    interactive program drew ${drawn} bytes before quitting`);
  for (const e of r.evs) {
    logEv(e);
    if (e.type === "step_completed") {
      done.add(e.step);
      results.push(`✓ ${e.step} (${e.done}/${e.total})`);
    }
    if (e.type === "disk_stats") changed = e.changed ?? [];
  }
  if (!done.has(step.id)) {
    failures++;
    const ec = r.evs.find((e) => e.type === "command_finished")?.exit_code;
    results.push(`✗ ${step.id}: finished (exit ${ec}) without completing the step, skipping\n    $ ${step.command}\n      ${strip(r.out).trim().split("\n").slice(-12).join("\n      ")}`);
    await post(`/api/session/${id}/skip`, { step: step.id });
  }
}

// ---------- inspection ----------
if (changed[0]) {
  const d = await fetch(`${base}/api/session/${id}/diff?path=${encodeURIComponent(changed[0].path)}`).then((r) => r.json());
  console.log(`  diff ${changed[0].path}:`, d.error ?? `${d.text.length} bytes\n${d.text.slice(0, 300)}`);
}
const log = await fetch(`${base}/api/session/${id}/install-log`).then((r) => r.json());
console.log(`  install log:`, log.error ?? `${log.text.length} bytes, tail: ${JSON.stringify(log.text.slice(-120))}`);

// ---------- input into a running command: answer a `read`, then Ctrl-C a sleep ----------
{
  let sent = false;
  const r = await run(`read -p "name? " n; echo "hello $n"`, (l) => {
    if (!sent && l.t === "out" && l.d.includes("name?")) {
      sent = true;
      void post(`/api/session/${id}/input`, { d: "archil\r" });
    }
  });
  const ok = strip(r.out).includes("hello archil");
  results.push(`${ok ? "✓" : "✗"} typed input reaches a running command`);
  if (!ok) failures++;
}
{
  const t1 = performance.now();
  let sent = false;
  const r = await run(`echo started; sleep 60; echo not-interrupted`, (l) => {
    if (!sent && l.t === "out" && l.d.includes("started")) {
      sent = true;
      void post(`/api/session/${id}/input`, { d: "\x03" });
    }
  });
  const ms = Math.round(performance.now() - t1);
  const ok = !strip(r.out).includes("not-interrupted") && ms < 20_000;
  results.push(`${ok ? "✓" : "✗"} Ctrl-C stops a running command (${ms} ms)`);
  if (!ok) failures++;
}

// ---------- end ----------
const end = await post(`/api/session/${id}/end`, {});
for (const e of end.events ?? []) logEv(e);
const ended = (end.events ?? []).find((e: Ev) => e.type === "session_ended");
if (ended) console.log(`session: ${ended.vms} VMs, ${ended.vm_ms} ms of VM time, ≈$${ended.est_usd}`);
const deleted = (end.events ?? []).some((e: Ev) => e.type === "disk_deleted");
results.push(`${deleted ? "✓" : "✗"} your disk deleted at the end`);
if (!deleted) failures++;

console.log("\n" + results.join("\n"));
process.exit(failures ? 1 : 0);
