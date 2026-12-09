/**
 * M1: `npm run session -- <github-url> [--exec "<command>"] [--gallery]`
 * Sets the repo up on its Archil disk if needed, boots a full-machine sandbox, and attaches your terminal to its shell.
 * With --exec, runs one command non-interactively, prints its exit code and timings, then ends.
 * Ctrl-] ends an interactive session (or type `exit`).
 */
import { parseRepo } from "../core/github.js";
import { endAllSessions, newSessionId, Session } from "../core/session.js";
import { SessionEvents } from "../core/events.js";

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const url = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--exec");
if (!url) {
  console.error('usage: npm run session -- <github-url> [--exec "<command>"] [--gallery]');
  process.exit(2);
}
const execCmd = flag("--exec");
const ref = parseRepo(url);
const log = (s: string) => process.stderr.write(`\x1b[2m${s}\x1b[0m\n`);

const events = new SessionEvents(newSessionId());
let finished: (ev: { exit_code: number; duration_ms?: number }) => void = () => {};
const commandDone = new Promise<{ exit_code: number; duration_ms?: number }>((r) => (finished = r));
events.subscribe((ev) => {
  if (ev.type === "warmup_step") log(`  warm-up ${ev.step}: ${ev.status}${ev.ms != null ? ` (${ev.ms} ms)` : ""}${ev.detail ? `: ${ev.detail}` : ""}`);
  else if (ev.type === "command_finished") finished(ev as never);
  else if (ev.type !== "disk_stats") log(`  ${ev.type}${ev.ms != null ? ` ${ev.ms} ms` : ""}`);
});

let shuttingDown = false;
async function shutdown(code: number) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  await endAllSessions("user");
  process.exit(code);
}
process.on("SIGINT", () => void shutdown(130));
process.on("SIGTERM", () => void shutdown(143));

log(`archil.run → ${ref.key}`);
const session = await Session.start(ref, {
  events,
  cols: process.stdout.columns || 120,
  rows: process.stdout.rows || 32,
  gallery: argv.includes("--gallery"),
});

// Wait for the first prompt.
await new Promise<void>((resolve) => {
  if (session.promptReadyMs !== undefined) return resolve();
  const off = events.subscribe((ev) => ev.type === "prompt_ready" && (off(), resolve()));
});
log(`\n  ⏱  time to first prompt: ${session.promptReadyMs} ms (from start, at the orchestrator)\n`);

if (execCmd) {
  let out = "";
  session.onData((s) => (out += s));
  await session.write(execCmd + "\n");
  const r = await commandDone;
  process.stdout.write(out.replace(/\r/g, "") + "\n");
  log(`  exit ${r.exit_code} in ${r.duration_ms} ms`);
  await session.end("user");
  log(`  session ended, fork deleted`);
  process.exit(r.exit_code === 0 ? 0 : 1);
} else {
  session.onData((s) => process.stdout.write(s));
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.on("data", (b: Buffer) => {
    if (b.length === 1 && b[0] === 0x1d) return void shutdown(0); // Ctrl-]
    void session.write(b.toString("utf8"));
  });
  process.stdout.on("resize", () => void session.resize(process.stdout.columns, process.stdout.rows));
  events.on("event", (ev) => {
    if (ev.type === "session_ended") {
      log(`\n  session ended (${ev.reason}): ${ev.commands} commands, ${ev.changed_files} files changed`);
      void shutdown(0);
    }
  });
}
