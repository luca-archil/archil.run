# archil.run

Paste a public GitHub repo and get a live terminal with the code cloned and the dependencies installed, powered by
[Archil](https://archil.com) disks. One Next.js app, deployable to Vercel.

## How it works

**Every repo lives on its own named Archil disk** (`ar-repo-…`, visible on the Archil console's Disks page). The first
visit sets it up once, all onto the disk:
- **Node and Python** (npm / pnpm / yarn / uv / requirements / setup.py): built-in recipes install the dependencies;
  Python repos also get their interpreter and `uv` on the disk.
- **Everything else** (C/C++, Rust, Go, Ruby, Java, ...) and any recipe that fails: Claude reads how the project builds
  itself (CI workflows, README, build files) and writes a setup script that installs the toolchain, dependencies and
  system libraries onto the disk and builds the project. The warm-up runs it; if it fails, Claude gets the log and
  fixes it (up to 5 attempts). Repos that can't work here (Windows-only, needs Docker or a GPU) are refused with a
  reason. `src/core/serverless/setup-agent.ts`.
- C/C++ headers the code includes (`ncurses.h`, `openssl/…`) are fetched as Ubuntu packages into a sysroot on the disk.

Everyone after that starts from the same disk, read-only, with the project already built. Nothing is cloned or
installed per visitor.

**Every command boots a fresh microVM** (`archil.exec`) with the repo disk mounted read-only, runs, and is deleted.
Nothing runs between commands.

- Each visitor gets a small disk of their own (`ar-me-…`, created in ~0.1 s). An overlay layer saves edits, deletes,
  `cd`, `export` and aliases there between VMs. It's deleted when the session ends.
- Terminal in ~0.1 s; ~0.3 s of VM start per command; costs nothing while you read.
- Typing into a running command works (REPLs, prompts, Ctrl-C).
- Limits: 5 minutes per command, no servers or open ports, no background processes, no tab completion.

`/compare` explains why archil.run runs serverless instead of a long-running sandbox per visitor, with live medians.

### Architecture (all on Vercel)

| Piece | Where |
|---|---|
| Pages, sign-in (GitHub OAuth) | Next.js on Vercel |
| Start a session (warm-up if needed, create the visitor's disk) | `POST /api/session`, streams NDJSON events |
| Run a command | `POST /api/session/:id/run`, one exec per request, streams output + events |
| Keystrokes while a command runs | `POST /api/session/:id/input` → a queue on the state disk that the running request polls every 250 ms (streamed execs can't be reattached from another request) |
| Line editor (history, ←/→) | In the browser (`components/Terminal.tsx`) |
| State: ownership records, repos, sessions | Objects on an Archil disk of our own (`ar-state-…`, `src/core/kv.ts`); a JSON file in `.data/` if unset |
| Idle/time limits, orphan cleanup | Vercel Cron every minute → `/api/cron/sweep`; the browser also ends the session on close |

### Guided tours
Each repo gets a short tour: a few Archil steps plus repo-specific commands written by Claude. Every proposed
command is run once in a throwaway VM before visitors see it. Failing commands go back to Claude once, and only passing
steps are kept. Without an Anthropic key, a heuristic tour is used.

### Safety
The Archil workspace may be shared with other people's work. archil.run creates **no sandboxes**, only disks and
short-lived exec VMs. It only deletes disks whose IDs it recorded when it created them, after re-checking the live name
(`ar-` prefix) against the record (`src/core/archil.ts`). The records themselves live on the state disk, which the
guard refuses to delete. It never lists disks to choose what to act on; every cleanup
works from its own records. The Archil API key stays on the server (never in the browser or a VM). Visitor code runs as
an unprivileged user, the repo disk is mounted read-only (enforced even against root in the VM), and egress is limited to
package registries and git hosts.

## Run locally

```sh
. ~/.nvm/nvm.sh                      # Node 22+
cp .env.example .env                 # ARCHIL_API_KEY, ARCHIL_REGION (+ optional keys)
npm install
npm run dev                          # http://localhost:3000
```

Without GitHub OAuth keys the app runs in dev mode (no sign-in); in production it refuses sessions until they're set.
Without `ARCHIL_STATE_DISK_ID`, state lives in `.data/kv.json`. Deploying: see [DEPLOY.md](DEPLOY.md).

## Scripts

| | |
|---|---|
| `npm run tour:e2e -- <owner/repo>` | Against the running app: start a session, run every tour step, diff, install log, typed input, Ctrl-C, end |
| `npm run sweep -- [--out f.json] owner/repo …` | Compatibility sweep: set up each repo and run its tour (`--cleanup` retires their disks) |
| `npm run disk:peek -- <owner/repo> ["cmd"]` | Read-only look at one of our repo disks |
| `npm run state:create` | Create the state disk (once); prints `ARCHIL_STATE_DISK_ID` |
| `npm run import-state [-- path]` | One-time import of the old orchestrator's `.data/state.json` into the current store |
| `npm test` | Unit tests |

## Layout

```
app/                  pages (home, /<owner>/<repo> mirroring github.com URLs, /compare, /stats, /admin) and API routes
components/           Workspace (repo page), Terminal (xterm + line editor), workspace/ panels
lib/                  types shared with the browser, server data access, API helpers
src/core/             archil.ts (client + ownership guard), kv.ts + store.ts (state), manifest.ts (stack detection,
                      install plans), tour.ts (Claude tours), refresh.ts, limits.ts, views.ts, markers.ts, network.ts
src/core/serverless/  warmup.ts (repo disk setup), setup-agent.ts (Claude-written setup), session.ts (sessions, commands,
                      sweep), scripts.ts (in-VM shell)
data/                 gallery.json (curated repos shown first on the home page)
```
