# archil.run

Paste a public GitHub repo and get a live terminal with the code cloned and the dependencies installed, powered by
[Archil](https://archil.com) disks.

## How it works

**Every repo lives on its own named Archil disk** (`ar-repo-…`, visible on the Archil console's Disks page). The first
visit sets it up once: clone, detect the stack (npm / pnpm / yarn / uv / Poetry / requirements / setup.py), and install
the dependencies, all onto the disk. Python repos also get their interpreter and `uv` stored on the disk, so the disk
works in any VM image. Everyone after that starts from the same disk, read-only. Nothing is cloned or installed per visitor.

Visitors choose how to run it:

### Serverless (default)
- **Every command boots a fresh microVM** (`archil.exec`) with the repo disk mounted read-only, runs, and is deleted.
  Nothing runs between commands.
- Each visitor gets a small scratch disk (`ar-me-…`, created in ~0.1 s). An overlay layer saves edits, deletes, `cd`,
  `export` and aliases there between VMs.
- Terminal in ~0.1 s; ~0.3 s of VM start per command; costs nothing while you read.
- Limits: 5 minutes per command, no servers or open ports, no background processes.

### Full machine
- **One long-running sandbox per visitor**, booted from a snapshot image (`images.build()`), with the **same repo disk
  mounted read-only** and an overlay for the visitor's changes. Terminal in ~1–3 s.
- A normal shell: instant commands, tab completion, background jobs, dev servers, long commands.
- Billed per hour while it runs; one sandbox per visitor, capped (others wait in a queue).
- The sandbox is deleted when you leave, go idle (10 min) or hit the hard cap (30 min).

`/compare` on the site shows the trade-offs side by side, with live medians from real sessions.

### Guided tours
Each repo gets a short tour: a few Archil steps plus repo-specific commands written by Claude. Every proposed
command is run once in a throwaway VM before visitors see it. Failing commands go back to Claude once, and only passing
steps are kept. Without an Anthropic key, a heuristic tour is used.

### Safety
The Archil workspace may be shared with other people's work, so the code only ever stops or deletes sandboxes **and
disks** whose IDs it recorded when it created them, after re-checking the live name (`ar-` prefix) and, for sandboxes,
the `app=archil-run` label (`src/core/archil.ts`). It never lists sandboxes or disks to choose what to act on. Visitor
code runs as an unprivileged user, the repo disk is mounted read-only (enforced even against root in the VM), and egress
is limited to package registries and git hosts.

## Run locally

```sh
. ~/.nvm/nvm.sh                      # Node 22+ via nvm
cp .env.example .env                 # ARCHIL_API_KEY, ARCHIL_REGION, ORCHESTRATOR_SECRET (+ optional keys)
npm install && (cd web && npm install)
cp web/.env.local.example web/.env.local   # same ORCHESTRATOR_SECRET

npm run orchestrator                 # :8787
(cd web && npm run dev)              # :3000
```

Optional: `ANTHROPIC_API_KEY` (Claude-written tours) and `GITHUB_TOKEN` (higher GitHub API rate limits; clones stay
anonymous). Without GitHub OAuth keys, the web app runs in dev mode (no sign-in); in production it refuses sessions until they're
set. A Cloudflare Turnstile bot check is optional: set its two keys to turn it on.

The orchestrator holds WebSockets, so it needs a long-running host (a VM, Fly.io, Render, …). The web app can run on
Vercel.

## Scripts

| | |
|---|---|
| `npm run session -- <url> [--exec "cmd"]` | CLI: set up the repo if needed, open a full-machine session in your terminal (Ctrl-] to end) |
| `npm run e2e -- <owner/repo> ["cmd"]` | Orchestrator WebSocket end-to-end test |
| `npm run tour:e2e -- <owner/repo> [--serverless]` | Runs every tour step and checks it completes |
| `npm run keys:e2e` | Serverless terminal: typing, history, REPL, Ctrl-C, exit |
| `npm run gallery:check [-- owner/repo …]` | Set up gallery repos and run their test commands |
| `npm run sweep -- [--out f.json] owner/repo …` | Compatibility sweep: set up each repo and run its tour (`--cleanup` removes their disks) |
| `npm run disk:peek -- <owner/repo> ["cmd"]` | Read-only look at one of our repo disks |
| `npm run probe:exec` / `probe:exec2` | Serverless feasibility probes (create and delete their own `ar-probe-*` disks) |
| `npm run probe:sandbox -- <owner/repo> [build:<image>]` | Full-machine probe: two of our own sandboxes mount a repo disk read-only, then are deleted |
| `npm test` | Unit tests |

## Layout

```
src/core/             archil.ts (client + ownership guard), session.ts (full machine), image.ts (sandbox image),
                      manifest.ts (stack detection, install plans), tour.ts (Claude tours), refresh.ts, store.ts,
                      events.ts, markers.ts (prompt markers), network.ts (egress), github.ts, config.ts
src/core/serverless/  warmup.ts (repo disk setup), session.ts (a VM per command), scripts.ts (in-VM shell), verify.ts
src/server/           orchestrator HTTP + WebSocket, limits/queue, views, session tokens
src/cli/              session CLI
web/                  Next.js app (home, /gh/<owner>/<repo>, /compare, /stats, /admin)
data/                 gallery.json (curated repos shown first on the home page)
```
