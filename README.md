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

**`.archil.json`.** A repo can pin its own setup by committing `.archil.json` at its root:

```json
{
  "setup": "make deps && make",
  "apt": ["libncurses-dev"],
  "env": { "RUST_LOG": "info" },
  "commands": ["make test", "./bin/app --help"],
  "tour": { "summary": "…", "steps": [{ "title": "Run the tests", "command": "make test", "explain": "…" }] }
}
```

Every field is optional. `setup` replaces the built-in recipe and Claude (Claude repairs it if it fails here); `env`
applies to setup and every visitor command; the `tour` replaces the generated one. It runs with the same trust as the
repo's code (unprivileged throwaway VM, egress allowlist). Any setup that worked can be copied as a `.archil.json`
from the install log panel. `lib/archil-config.ts`.

**Ask Claude.** A floating button on the terminal opens a small panel: visitors ask about the repo in plain English
and Claude (Sonnet) reads the code and runs commands to answer. Each command goes through the same path as a typed
one (fresh VM, the visitor's own disk, same egress allowlist) and shows in the terminal. Nothing is sent until a
visitor asks; answers are short, a question runs at most a few commands, and there are per-session and per-day caps
(`ASK_*` in `.env.example`). `src/core/serverless/assistant.ts`.

Everyone after that starts from the same disk, read-only, with the project already built. Nothing is cloned or
installed per visitor.

**Every command boots a fresh microVM** (`archil.exec`) with the repo disk mounted read-only, runs, and is deleted.
Nothing runs between commands.

- Each visitor gets a small disk of their own (`ar-me-…`, created in ~0.1 s). An overlay layer saves edits, deletes,
  `cd`, `export` and aliases there between VMs. It's deleted when the session ends.
- Terminal in ~0.1 s; ~0.3 s of VM start per command; costs nothing while you read.
- Typing into a running command works (REPLs, prompts, Ctrl-C).
- Limits: 280 s (4 min 40 s) per command, no servers or open ports, no background processes, no tab completion.

`/compare` explains why archil.run runs serverless instead of a long-running sandbox per visitor, with live medians.

### Architecture (all on Vercel)

| Piece | Where |
|---|---|
| Pages, sign-in (GitHub OAuth) | Next.js on Vercel |
| Start a session (warm-up if needed, create the visitor's disk) | `POST /api/session`, streams NDJSON events |
| Run a command | `POST /api/session/:id/run`, one exec per request, streams output + events |
| Keystrokes while a command runs | `POST /api/session/:id/input` → a queue on the state disk that the running request polls every 250 ms (streamed execs can't be reattached from another request) |
| Ask Claude | `POST /api/session/:id/ask`, streams NDJSON (answer lines, plus output and events of the commands it runs) |
| Other session calls | `/api/session/:id/diff`, `/install-log`, `/skip`, `/end` (the browser calls `/end` when the tab closes) |
| Background refresh after new commits | `/api/repo/:owner/:repo` |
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
an unprivileged user, and the repo disk is mounted read-only (enforced even against root in the VM).

Egress: visitor commands, the clone and install, and the checks of proposed tour commands run with an allowlist
(`src/core/network.ts`): package registries, git hosts, official toolchain download hosts, and Ubuntu/Debian mirrors.
That is the default, `EGRESS_POLICY=strict`. `EGRESS_POLICY=open` removes the allowlist, so those VMs have
unrestricted egress. Short internal execs that only read the disks (repo inspection, warm-up metadata, setup context)
pass no policy, so they get the Archil default.

## Run locally

```sh
. ~/.nvm/nvm.sh                      # Node 22.9+ (the scripts use --env-file-if-exists)
cp .env.example .env                 # ARCHIL_API_KEY, ARCHIL_REGION (+ optional keys)
npm install
npm run dev                          # http://localhost:3000
```

Without GitHub OAuth keys the app runs in dev mode (no sign-in); in production it refuses sessions until they're set.
Without `ARCHIL_STATE_DISK_ID`, state lives in `.data/kv.json` (`DATA_DIR` changes the folder). To try a repo's
`.archil.json` before it is committed, set `DEV_ARCHIL_CONFIG="owner/repo:/path/to/file.json"` (local dev only).
Claude setup and tours accept `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`; Ask Claude needs `ANTHROPIC_API_KEY`.
`.env.example` lists the main variables. Every limit and its default is in `src/core/config.ts` (Ask Claude's
in `src/core/serverless/assistant.ts`). Deploying: see [DEPLOY.md](DEPLOY.md).

## Scripts

| | |
|---|---|
| `npm run tour:e2e -- <owner/repo>` | Against the running app at `APP_URL` (default `http://localhost:3000`), in dev mode with GitHub sign-in and Turnstile (`TURNSTILE_SECRET_KEY`) not configured, since it starts sessions without signing in or a bot-check token: start a session, run every tour step, diff, install log, typed input, Ctrl-C, end |
| `npm run sweep -- [--out f.json] [--concurrency N] owner/repo …` | Compatibility sweep: set up each repo and run its tour through `tour:e2e`, so the app must be running at `APP_URL`, set up as for `tour:e2e`. Writes `sweep.json` by default; 3 repos at a time by default (`--cleanup` retires their disks) |
| `npm run disk:peek -- <owner/repo> ["cmd"]` | Read-only look at one of our repo disks |
| `npm run state:create` | Create the state disk (once); prints `ARCHIL_STATE_DISK_ID` |
| `npm run import-state [-- path]` | One-time import of the old orchestrator's `.data/state.json` into the current store |
| `npm test` | Unit tests |
| `npm run typecheck` | TypeScript check. It needs Next's generated route types (`RouteContext`, `LayoutProps`); if it reports them missing, run `npx next typegen` first |
| `npm run build` | Production build |

## Layout

```
app/                  pages (home with "Your repos" and the gallery, /<owner>/<repo> mirroring github.com URLs, /compare, /stats, /admin) and API routes
components/           Workspace (repo page), Terminal (xterm + line editor), workspace/ panels
lib/                  types shared with the browser, server data access, API helpers
src/core/             archil.ts (client + ownership guard), config.ts (env limits), kv.ts + store.ts (state),
                      manifest.ts (stack detection, install plans), tour.ts (Claude tours), github.ts, events.ts,
                      refresh.ts, limits.ts, views.ts, markers.ts, network.ts
src/core/serverless/  warmup.ts (repo disk setup), setup-agent.ts (Claude-written setup), session.ts (sessions, commands,
                      sweep), scripts.ts (in-VM shell), assistant.ts (Ask Claude), verify.ts (checks proposed commands)
data/                 gallery.json (curated repos shown on the home page, after a signed-in visitor's own repos)
```
