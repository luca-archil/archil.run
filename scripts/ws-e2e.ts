/**
 * End-to-end check of the orchestrator's session API, as the web app + browser would use it:
 * POST /internal/sessions → WS attach → wait for prompt → run a command → resize → end.
 * Usage: npm run e2e -- <owner/repo> ["<command>"]
 */
import "dotenv/config";
import WebSocket from "ws";

const base = process.env.ORCHESTRATOR_URL ?? "http://localhost:8787";
const repo = process.argv[2] ?? "expressjs/cors";
const cmd = process.argv[3] ?? "echo hello-from-$(whoami) && tput cols";

const t0 = performance.now();
const res = await fetch(`${base}/internal/sessions`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-orchestrator-secret": process.env.ORCHESTRATOR_SECRET! },
  body: JSON.stringify({ repo, user: "system:e2e", cols: 100, rows: 30 }),
});
const body = await res.json();
if (!res.ok) throw new Error(`start failed: ${res.status} ${JSON.stringify(body)}`);
console.log("session", body.sessionId);

const ws = new WebSocket(`${base.replace(/^http/, "ws")}/ws/sessions/${body.sessionId}?token=${encodeURIComponent(body.token)}`);
let out = "";
let sentCmd = false;
await new Promise<void>((resolve, reject) => {
  ws.on("error", reject);
  ws.on("message", (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.t === "out") out += m.d;
    if (m.t !== "ev") return;
    const e = m.e;
    if (e.type !== "disk_stats") console.log(" ev", e.type, e.ms != null ? `${e.ms}ms` : "", e.step ?? "", e.status ?? "");
    if (e.type === "prompt_ready" && !sentCmd) {
      sentCmd = true;
      console.log(` ⏱ prompt in browser-equivalent: ${Math.round(performance.now() - t0)} ms`);
      ws.send(JSON.stringify({ t: "resize", c: 140, r: 40 }));
      setTimeout(() => ws.send(JSON.stringify({ t: "in", d: cmd + "\r" })), 300);
      // If the command hangs (pager, prompt for input…), show the screen and end.
      setTimeout(() => {
        console.log(" ⚠ no command_finished after 20 s; terminal tail:\n" + JSON.stringify(out.slice(-600)));
        ws.send(JSON.stringify({ t: "end" }));
      }, 20_000).unref();
    }
    if (e.type === "command_finished") {
      console.log(" command exit", e.exit_code, "output:\n" + out.split(cmd).pop()?.trim());
      ws.send(JSON.stringify({ t: "end" }));
    }
    if (e.type === "session_ended") {
      console.log(" ended:", e.reason, `${e.commands} cmds`);
      resolve();
    }
    if (e.type === "error") reject(new Error(e.message));
  });
});
ws.close();
