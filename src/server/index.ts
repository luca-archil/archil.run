/**
 * archil.run orchestrator: a long-running Node service (not Vercel; it holds WebSockets).
 * Holds the Archil API key. The browser never talks to a sandbox directly (SPEC §3 rule 1).
 *
 * Public:    GET  /healthz, /api/repos/:owner/:repo, /api/gallery, /api/stats, /api/compare
 *            GET  /api/sessions/:id/events?token=…   (SSE: the session event stream)
 *            WS   /ws/sessions/:id?token=…           (terminal bytes + events)
 * Internal (x-orchestrator-secret, called by the web app after auth/limits):
 *            POST /internal/sessions                 {repo, user?, cols?, rows?}
 *            POST /internal/sessions/:id/end
 *            GET  /internal/admin
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { config } from "../core/config.js";
import { parseRepo, UserFacingError } from "../core/github.js";
import { endAllSessions, getSession, liveSessions, reapOrphanedSessionForks, Session, type LiveSession } from "../core/session.js";
import { checkInternalSecret, signSessionToken, verifySessionToken } from "./tokens.js";
import { repoView, galleryView, statsView, adminView, compareView } from "./views.js";
import { admitSession, AdmissionError } from "./limits.js";
import { gcRetiredGoldens, maybeRefresh, retireLegacyGoldens } from "../core/refresh.js";
import { store } from "../core/store.js";
import { ensureTour } from "../core/tour.js";
import { gcDisks, reapOrphanedScratchDisks, ServerlessSession } from "../core/serverless/session.js";
import { warmupDisk } from "../core/serverless/warmup.js";

const DISCONNECT_GRACE_MS = 60_000;
const attached = new Map<string, number>();
const graceTimers = new Map<string, NodeJS.Timeout>();

function startGrace(id: string) {
  clearTimeout(graceTimers.get(id));
  graceTimers.set(
    id,
    setTimeout(() => {
      graceTimers.delete(id);
      if ((attached.get(id) ?? 0) === 0) void getSession(id)?.end("disconnect");
    }, DISCONNECT_GRACE_MS),
  );
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", ...cors() });
  res.end(JSON.stringify(body));
}
function cors() {
  return {
    "access-control-allow-origin": process.env.WEB_ORIGIN ?? "http://localhost:3000",
    "access-control-allow-headers": "content-type",
  };
}
async function readJson(req: IncomingMessage, max = 16_384): Promise<any> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > max) throw new UserFacingError("Request too large");
  }
  return body ? JSON.parse(body) : {};
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const path = url.pathname;
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors());
      return res.end();
    }
    if (path === "/healthz") return send(res, 200, { ok: true, live: liveSessions().length, killSwitch: config.killSwitch });

    let m: RegExpMatchArray | null;
    if (req.method === "GET" && (m = path.match(/^\/api\/repos\/([^/]+)\/([^/]+)$/))) {
      const ref = parseRepo(`${m[1]}/${m[2]}`);
      void maybeRefresh(ref).catch(() => {});
      void ensureTour(ref);
      return send(res, 200, repoView(ref));
    }
    if (req.method === "GET" && path === "/api/gallery") return send(res, 200, galleryView());
    if (req.method === "GET" && path === "/api/stats") return send(res, 200, statsView());
    if (req.method === "GET" && path === "/api/compare") return send(res, 200, compareView());

    if (req.method === "GET" && (m = path.match(/^\/api\/sessions\/([\w-]+)\/events$/))) {
      const id = m[1];
      if (!verifySessionToken(url.searchParams.get("token") ?? "", id)) return send(res, 401, { error: "bad token" });
      const s = getSession(id);
      if (!s) return send(res, 404, { error: "no such session" });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", ...cors() });
      const off = s.events.subscribe((ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`));
      req.on("close", off);
      return;
    }

    if (path.startsWith("/internal/")) {
      if (!checkInternalSecret(req.headers["x-orchestrator-secret"] as string | undefined)) return send(res, 401, { error: "unauthorized" });

      if (req.method === "POST" && path === "/internal/sessions") {
        const body = await readJson(req);
        const ref = parseRepo(String(body.repo ?? ""));
        const mode = body.mode === "serverless" ? "serverless" : "machine";
        admitSession(String(body.user ?? "anon"), typeof body.ticket === "string" ? body.ticket.slice(0, 64) : undefined, mode);
        const opts = { user: body.user, cols: Number(body.cols) || undefined, rows: Number(body.rows) || undefined };
        const { session, ready } = mode === "serverless" ? ServerlessSession.launch(ref, opts) : Session.launch(ref, opts);
        ready.catch(() => {}); // failures are reported on the event stream
        startGrace(session.id); // ends the session if no browser ever attaches
        return send(res, 200, { sessionId: session.id, token: signSessionToken(session.id, config.sessionHardCapSec + 600) });
      }
      if (req.method === "POST" && (m = path.match(/^\/internal\/sessions\/([\w-]+)\/end$/))) {
        await getSession(m[1])?.end("user");
        return send(res, 200, { ok: true });
      }
      if (req.method === "GET" && path === "/internal/admin") return send(res, 200, adminView());
      if (req.method === "POST" && path === "/internal/killswitch") {
        // Runtime kill switch (the env var sets the boot value). Disables new sessions and warm-ups instantly.
        const body = await readJson(req);
        config.killSwitch = !!body.on;
        console.log(`kill switch ${config.killSwitch ? "ON" : "off"}`);
        if (config.killSwitch && body.endLive) await endAllSessions("shutdown");
        return send(res, 200, { killSwitch: config.killSwitch });
      }
      if (req.method === "POST" && path === "/internal/serverless/retire") {
        // Drop a repo's serverless disk (e.g. after a test sweep). The disk goes on the retired list and is deleted by
        // gcDisks via destroyOwnedDisk (our records + name check) once no live session mounts it.
        const ref = parseRepo(String((await readJson(req)).repo ?? ""));
        const s = store.getRepo(ref.key)?.serverless;
        if (!s?.diskId) return send(res, 404, { error: "no serverless disk recorded for this repo" });
        store.patchRepo(ref.key, { serverless: { status: "failed", error: "Removed; open it again to set it up.", retiredDisks: [...(s.retiredDisks ?? []), s.diskId] } });
        const deleted = await gcDisks();
        return send(res, 200, { retired: s.diskName, deleted });
      }
      if (req.method === "POST" && path === "/internal/warmup") {
        // Pre-warm (gallery repos don't count toward the daily warm-up cap). Returns once ready or failed.
        const body = await readJson(req);
        const ref = parseRepo(String(body.repo ?? ""));
        const existing = store.getRepo(ref.key);
        // Both modes run on the repo's Archil disk, so there's one warm-up.
        if (existing?.serverless?.status === "ready" && !body.force) return send(res, 200, { status: "ready", already: true });
        const steps: unknown[] = [];
        try {
          const rec = await warmupDisk(ref, { gallery: true, onStep: (s) => steps.push(s) });
          void gcDisks().catch(() => {});
          return send(res, 200, { status: rec.status, steps, disk: rec.diskName, manifest: rec.manifest });
        } catch (e) {
          return send(res, 200, { status: "failed", error: (e as Error).message, steps });
        }
      }
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    if (e instanceof AdmissionError) return send(res, 429, { error: e.message, queue: e.queue });
    if (e instanceof UserFacingError || (e as Error).message?.startsWith("Not a GitHub repo")) return send(res, 400, { error: (e as Error).message });
    console.error(e);
    send(res, 500, { error: "internal error" });
  }
});

// WebSocket: {t:"in",d} {t:"resize",c,r} {t:"end"} {t:"skip",step} {t:"diff",path,req} {t:"peek",what}
//        ←→  {t:"out",d} {t:"ev",e} {t:"diff",...} {t:"peek",...}
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://x");
  const m = url.pathname.match(/^\/ws\/sessions\/([\w-]+)$/);
  const id = m?.[1];
  const s = id ? getSession(id) : undefined;
  if (!id || !s || !verifySessionToken(url.searchParams.get("token") ?? "", id)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => attach(ws, s));
});

function attach(ws: WebSocket, s: LiveSession) {
  attached.set(s.id, (attached.get(s.id) ?? 0) + 1);
  clearTimeout(graceTimers.get(s.id));
  const out = (msg: unknown) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));
  const offEv = s.events.subscribe((e) => out({ t: "ev", e }));
  const offData = s.onData((d) => out({ t: "out", d }));
  ws.on("message", (raw) => {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.t === "in" && typeof msg.d === "string") void s.write(msg.d.slice(0, 16_384));
    else if (msg.t === "resize") void s.resize(Number(msg.c), Number(msg.r));
    else if (msg.t === "end") void s.end("user");
    else if (msg.t === "skip" && typeof msg.step === "string") s.skipStep(msg.step);
    else if (msg.t === "diff" && typeof msg.path === "string") {
      s.diff(msg.path.slice(0, 1024)).then(
        (d) => out({ t: "diff", req: msg.req, ...d }),
        (e) => out({ t: "diff", req: msg.req, path: msg.path, error: e instanceof UserFacingError ? e.message : "Couldn't read that diff." }),
      );
    } else if (msg.t === "peek" && msg.what === "install_log") {
      s.peekInstallLog().then(
        (text) => out({ t: "peek", what: "install_log", text }),
        () => out({ t: "peek", what: "install_log", error: "Couldn't read the install log." }),
      );
    }
  });
  ws.on("close", () => {
    offEv();
    offData();
    const n = (attached.get(s.id) ?? 1) - 1;
    attached.set(s.id, n);
    if (n === 0 && !s.ended) startGrace(s.id);
  });
}

async function shutdown() {
  console.log("shutting down: ending all sessions…");
  await endAllSessions("shutdown");
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

const reaped = await reapOrphanedSessionForks();
const reapedDisks = await reapOrphanedScratchDisks();
if (reapedDisks) console.log(`reaped ${reapedDisks} orphaned scratch disk(s) from a previous run (ours, by stored ID)`);
setInterval(() => void gcDisks().catch(() => {}), 10 * 60_000);
// Legacy golden sandboxes (fork design, before 2026-12-09) are retired and deleted by ID from our records.
const legacy = retireLegacyGoldens();
if (legacy) console.log(`retiring ${legacy} legacy golden sandbox(es) from our records`);
setInterval(() => void gcRetiredGoldens().catch(() => {}), 10 * 60_000);
void gcRetiredGoldens().catch(() => {});
if (reaped) console.log(`reaped ${reaped} orphaned session fork(s) from a previous run (ours, by stored ID)`);
server.listen(config.port, () => console.log(`orchestrator on :${config.port} (region ${config.archilRegion}, egress ${config.egress})`));
