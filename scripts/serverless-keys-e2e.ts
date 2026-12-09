/**
 * Serverless line editor, as a browser drives it: keystrokes one at a time (with ← editing and history),
 * an interactive program (python REPL) with input passed through, Ctrl-C, then `exit`.
 * Usage: npm run keys:e2e -- [owner/repo]
 */
import "dotenv/config";
import WebSocket from "ws";

const base = process.env.ORCHESTRATOR_URL ?? "http://localhost:8787";
const repo = process.argv[2] ?? "expressjs/cors";
const res = await fetch(`${base}/internal/sessions`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-orchestrator-secret": process.env.ORCHESTRATOR_SECRET! },
  body: JSON.stringify({ repo, user: "system:e2e", cols: 100, rows: 30, mode: "serverless" }),
});
const body = await res.json();
if (!res.ok) throw new Error(JSON.stringify(body));
const ws = new WebSocket(`${base.replace(/^http/, "ws")}/ws/sessions/${body.sessionId}?token=${encodeURIComponent(body.token)}`);
let out = "";
const wait = (re: RegExp, ms = 20000) =>
  new Promise<void>((ok, bad) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (re.test(out)) return clearInterval(iv), ok();
      if (Date.now() - t0 > ms) clearInterval(iv), bad(new Error(`timeout waiting for ${re}; tail: ${JSON.stringify(out.slice(-300))}`));
    }, 25);
  });
const type = async (s: string) => {
  for (const ch of s) {
    ws.send(JSON.stringify({ t: "in", d: ch }));
    await new Promise((r) => setTimeout(r, 8));
  }
};
const key = (d: string) => ws.send(JSON.stringify({ t: "in", d }));
const results: string[] = [];
let ended: (e: { reason: string; vms: number; est_usd: number }) => void = () => {};
const endedP = new Promise<{ reason: string; vms: number; est_usd: number }>((r) => (ended = r));
ws.on("message", (raw) => {
  const m = JSON.parse(raw.toString());
  if (m.t === "out") out += m.d;
  if (m.t === "ev" && m.e.type === "vm_finished") results.push(`vm #${m.e.n} ${m.e.kind} exit ${m.e.exit_code} ${m.e.total_ms} ms`);
  if (m.t === "ev" && m.e.type === "session_ended") ended(m.e);
});
await new Promise((r) => ws.on("open", r));
await wait(/visitor@archil/);
console.log("prompt shown");

// 1. typing with a typo fixed via ← and insert
await type("echo helo");
key("\x1b[D");
await type("l");
key("\r");
await wait(/\r\nhello\r\n/);
console.log("✓ line editing (← + insert) → hello");

// 2. history: ↑ recalls the last command
key("\x1b[A");
key("\r");
await wait(/hello[\s\S]*hello[\s\S]*hello/);
console.log("✓ ↑ history recalled the command");

// 3. interactive program: keystrokes pass through to the VM's PTY
await type("python3 -q");
key("\r");
await wait(/>>> $/);
await type("print(6*7)");
key("\r");
await wait(/\r\n42\r\n/);
key("\x04");
await wait(/visitor@archil[^\n]*\$ $/);
console.log("✓ python REPL: input passed through, 42, ^D back to prompt");

// 4. Ctrl-C a long command
await type("sleep 60");
key("\r");
await new Promise((r) => setTimeout(r, 1500));
const t0 = Date.now();
key("\x03");
await wait(/\^C[\s\S]*visitor@archil[^\n]*\$ $/);
console.log(`✓ ^C stopped sleep 60 in ${Date.now() - t0} ms`);

// 5. exit
await type("exit");
key("\r");
const e = await endedP;
console.log(`✓ exit ended the session (reason ${e.reason}, ${e.vms} VMs, ≈$${e.est_usd})\n` + results.join("\n"));
process.exit(0);
