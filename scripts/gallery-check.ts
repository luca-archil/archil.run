/**
 * M4: pre-warm every gallery repo through the orchestrator, then open a session on each and run its
 * test command. Prints a table for NOTES.md. Talks to the orchestrator over HTTP/WS only (it owns the state).
 * Usage: npm run gallery:check [-- owner/repo ...]
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import WebSocket from "ws";

const base = process.env.ORCHESTRATOR_URL ?? "http://localhost:8787";
const secret = process.env.ORCHESTRATOR_SECRET!;
const all: { repo: string; test: string }[] = JSON.parse(readFileSync("data/gallery.json", "utf8")).repos;
const only = process.argv.slice(2);
const repos = only.length ? all.filter((g) => only.includes(g.repo)) : all;

async function internal(path: string, body: unknown) {
  const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", "x-orchestrator-secret": secret }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

function runTest(repo: string, cmd: string): Promise<{ promptMs: number; exit: number; testMs?: number; tail: string }> {
  return new Promise(async (resolve, reject) => {
    const t0 = performance.now();
    const s = await internal("/internal/sessions", { repo, user: "system:gallery-check", cols: 160, rows: 40 });
    if (s.status !== 200) return reject(new Error(JSON.stringify(s.body)));
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/ws/sessions/${s.body.sessionId}?token=${encodeURIComponent(s.body.token)}`);
    let out = "";
    let promptMs = 0;
    const timer = setTimeout(() => {
      ws.send(JSON.stringify({ t: "end" }));
      reject(new Error("test timed out after 5 min"));
    }, 300_000);
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "out") out += m.d;
      if (m.t !== "ev") return;
      const e = m.e;
      if (e.type === "prompt_ready") {
        promptMs = Math.round(performance.now() - t0);
        out = "";
        ws.send(JSON.stringify({ t: "in", d: cmd + "\r" }));
      } else if (e.type === "command_finished") {
        clearTimeout(timer);
        ws.send(JSON.stringify({ t: "end" }));
        // eslint-disable-next-line no-control-regex
        const clean = out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
        resolve({ promptMs, exit: e.exit_code, testMs: e.duration_ms, tail: clean.trim().split("\n").slice(-4).join(" | ") });
      } else if (e.type === "error") {
        clearTimeout(timer);
        reject(new Error(e.message));
      }
    });
    ws.on("error", reject);
  });
}

const rows: string[] = [];
// Warm up to 3 at a time (each holds a build sandbox briefly), then test sequentially.
const queue = [...repos];
await Promise.all(
  Array.from({ length: 3 }, async () => {
    for (let g = queue.shift(); g; g = queue.shift()) {
      const t0 = performance.now();
      const w = await internal("/internal/warmup", { repo: g.repo });
      const ms = Math.round(performance.now() - t0);
      const install = w.body.manifest ? `${w.body.manifest.stack}, ${w.body.manifest.packageCount} pkgs, install ${(w.body.manifest.installMs / 1000).toFixed(1)}s, ok=${w.body.manifest.installOk}` : "";
      console.log(`warm ${g.repo}: ${w.body.status}${w.body.already ? " (already)" : ` in ${(ms / 1000).toFixed(1)}s`} ${install} ${w.body.error ?? ""}`);
    }
  }),
);
for (const g of repos) {
  try {
    const r = await runTest(g.repo, g.test);
    const line = `| ${g.repo} | ${(r.promptMs / 1000).toFixed(2)} s | \`${g.test}\` | ${r.exit === 0 ? "pass" : `FAIL (${r.exit})`} | ${r.testMs != null ? (r.testMs / 1000).toFixed(1) + " s" : "–"} |`;
    rows.push(line);
    console.log(line, r.exit !== 0 ? `\n    ${r.tail.slice(0, 300)}` : "");
  } catch (e) {
    rows.push(`| ${g.repo} | – | \`${g.test}\` | ERROR: ${(e as Error).message.slice(0, 80)} | – |`);
    console.log(rows.at(-1));
  }
}
console.log("\n| Repo | Prompt | Test | Result | Test time |\n|---|---|---|---|---|\n" + rows.join("\n"));
