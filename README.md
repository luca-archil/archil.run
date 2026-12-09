# archil.run

Paste a public GitHub repo, get a live terminal in ~1.5 s with the code cloned and dependencies installed.
See `NOTES.md` for architecture decisions, measured timings, and open questions.

## How it works

Two modes; **serverless is the default**.

### Serverless (default)
- Each repo lives on a **named Archil disk** (`ar-repo-…`, visible in the Archil console). Warm-up runs two exec calls:
  clone, then install.
- A visitor gets their own small disk (`ar-me-…`, ~90 ms). **Every command boots a fresh microVM** (`archil.exec`) with the
  repo disk mounted read-only and the visitor's disk read-write, runs, and is deleted. Edits, `cd` and `export` persist on the
  visitor's disk between VMs. Nothing runs between commands.
- Limits: 5 minutes per command, no servers/ports. Use full machine mode for those.

### Full machine (fork architecture)

- **Warm-up (first visit):** a *golden* sandbox clones the repo to `/workspace/repo`, detects the stack, installs
  dependencies as an unprivileged `visitor` user with no credentials present, writes `/workspace/.archilrun/manifest.json`,
  then **stops**. Stopping checkpoints its root disk.
- **Session (every visit after):** `fork()` of the stopped golden gives a copy-on-write branch of that disk, booted as a fresh
  sandbox. The browser's terminal is a PTY in the fork, streamed through the orchestrator. On leave, idle (10 min) or the
  hard cap (30 min), the fork is deleted.
- **Safety:** code only ever stops or deletes sandboxes **and disks** whose IDs it recorded at creation (`src/core/archil.ts`
  ownership guard). It never lists sandboxes or disks to pick targets. The Archil workspace is shared.

## Run locally

```sh
. ~/.nvm/nvm.sh                      # Node 22.23 via nvm
cp .env.example .env                 # ARCHIL_API_KEY, ARCHIL_REGION, ORCHESTRATOR_SECRET
npm install && (cd web && npm install)
cp web/.env.local.example web/.env.local   # same ORCHESTRATOR_SECRET

npm run orchestrator                 # :8787
(cd web && npm run dev)              # :3000
```

Without GitHub OAuth / Turnstile keys, the web app runs in dev mode (no sign-in, no bot check). In production it refuses sessions until they're set.

## Scripts

| | |
|---|---|
| `npm run m0` | M0 smoke test: golden → 3 forks → isolation check → cleanup |
| `npm run session -- <url> [--exec "cmd"]` | M1 CLI: warm if needed, open a session in your terminal (Ctrl-] to end) |
| `npm run e2e -- <owner/repo> ["cmd"]` | Orchestrator WebSocket end-to-end test |
| `npm run gallery:check [-- owner/repo …]` | Pre-warm gallery repos and run their test commands |
| `npm run tour:e2e -- <owner/repo>` | Runs every test-drive step and checks it auto-completes |
| `npm run tour:e2e -- <owner/repo> --serverless` | Same, in serverless mode |
| `npm run keys:e2e` | Serverless terminal: typing, history, REPL, Ctrl-C, exit |
| `npm run disk:peek -- <owner/repo> ["cmd"]` | Read-only look at one of our repo disks |
| `npm run probe:exec` / `probe:exec2` | Serverless feasibility probes (create and delete their own `ar-probe-*` disks) |
| `npm test` | Unit tests |

## Layout

```
src/core/      archil.ts (client + ownership guard), warmup.ts, session.ts, refresh.ts, events.ts,
               markers.ts (prompt-hook parsing), manifest.ts (stack detection, shell rc), network.ts (egress), store.ts
src/server/    orchestrator HTTP + WebSocket, limits/queue, views, session tokens
src/cli/       M1 session CLI
web/           Next.js app (home, /gh/<owner>/<repo>, /stats, /admin)
data/          gallery.json (candidates; Luca approves the final list)
```
