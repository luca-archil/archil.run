# archil.run — NOTES

Running log of decisions, measured timings, costs, and surprises. Docs read 2026-12-04.

## Sources read
- docs.archil.com/llms.txt (index)
- sdks/typescript, compute/sandboxes/introduction, api-reference/openapi.yaml (authoritative schema)
- concepts/branches-and-checkpoints, concepts/authorization, disks/access, concepts/sharing-disks, details/consistency
- api-reference create-sandbox, create-sandbox-connection, compute/sandboxes/{ssh-and-ports,firewall,images}
- reference/{limits,archil-cli}, administration/billing

## Key API facts (from docs)
- SDK: npm package `disk` (`import { Archil } from "disk"`), Node >= 22.19. `new Archil({ apiKey, region })`. Env `ARCHIL_API_KEY`.
- Sandboxes: `archil.createSandbox({ name, baseImage, vcpuCount, memSizeMiB, env, labels, ports, maxTtlSeconds, idleTtlSeconds, onTimeout, mounts })`.
  Default image `node:24-bookworm` (Node 24, Python 3, git, curl, C toolchain). pnpm/uv not listed: must install.
- REST mount schema (`SandboxMount`): `disk_id, path, subdirectory, read_only, conditional, queue_ms`. **No `branch` field.**
- PTY: `sandbox.run("/bin/bash", { terminal: { cols, rows }, cwd, env })` → handle with `output` (async iterable),
  `sendInput`, `wait`, `kill`, `disconnect`, `attach(id, {offset})`. Resize exists per prose but method name is undocumented. (Answers open Q1: yes, a PTY.)
- Ports: `ports: [3000]` at create, `exposePort/unexposePort`, port tokens with TTL (`X-Archil-Token`). (Answers Q2: yes.)
- Firewall: `network.egress { default, allow, deny }`, domains/wildcards/CIDRs, Developer plan+. `sandbox.updateNetwork()`. (Answers Q6.)
- Timeouts: `maxTtlSeconds` 60–86400, `idleTtlSeconds` 0–86400, `onTimeout: "pause" | "delete"`. Server-side backstop for our idle/hard cap.
- Fork: `sandbox.fork()` / `POST /api/sandboxes/{sid}/fork` checkpoints the sandbox's **root disk** and creates an isolated writable branch (~13 ms checkpoint, ~33 ms branch).
  Source with external mounts must be stopped first; external disks are NOT isolated by fork.
- Limits: Developer plan 20 concurrent sandboxes, 1,000 disks/region. Branch count limit undocumented.
- Pricing: $0.055/vCPU-h, $0.020/GiB-h (1 vCPU/2 GiB = $0.095/h); storage $0.20/GiB-month.
  → 30-min session on 2 vCPU/4 GiB ≈ $0.095. 10-min average session ≈ $0.03.

## CONFLICTS with SPEC (docs win)
1. **Disk tokens can't be scoped to a branch.** Tokens (`disk.createToken`, or `POST /api/disks/{id}/users` with `ttl`/`expiresAt`/`oneUse`/`readOnly`)
   reach the whole disk, all branches and checkpoints included. The docs say plainly that branches are not a security boundary.
   A visitor sandbox holding a disk token could mount the base (root) branch and write to it. That breaks SPEC §8 ("only the orchestrator writes the base").
2. **Managed sandbox mounts can't select a branch.** `SandboxMount` has no branch field. Mounting a branch means running `archil mount --branch X`
   inside the sandbox with `ARCHIL_MOUNT_TOKEN`, which brings back problem 1.
3. **Checkpoint/branch creation is CLI-only** (Linux `archil` client). There's no REST/SDK endpoint. `archil checkpoints create <mountpoint>` needs a mount;
   `archil branches create <disk_id> ... --from-checkpoint` needs `ARCHIL_API_KEY`. So the orchestrator host must be Linux with the archil client,
   or these steps run in a trusted sandbox that holds the API key.
4. Branch/checkpoint deletion: still unsupported (contact support). Open Q3 stands. Disk-delete behaviour with branches isn't documented (Q8).

## Architecture decision (2026-12-04, Luca): sandbox fork per visitor
**Option B: sandbox fork as the per-visitor branch.** Warm-up runs in a "golden" sandbox: clone and install onto its root disk
(e.g. `/workspace/<repo>`), write the manifest, then stop it. Stopping checkpoints the root disk. Each visitor gets `fork()` of the stopped golden sandbox:
a CoW branch of the disk, no credentials inside, real isolation, fewer moving parts. Refresh = fork golden → pull/reinstall → stop → swap pointer.
Trade-offs: "the disk" is the sandbox's root disk rather than a named Archil disk. Fork cold-boots from the checkpoint, so time to first prompt has to be measured.
Learn mode can still use real named disks/branches in its own tutorial sandboxes, where the token risk is acceptable because it's the learner's own disk.

## SDK findings (disk@1.19.0 type defs, more complete than the docs)
- `disk.createBranch({ name, fromCheckpoint, fromBranch?, idempotencyKey? })` and `disk.listBranches()` EXIST in the SDK, though the docs/OpenAPI don't list them.
  There's still **no SDK/API call to create a checkpoint** (CLI `archil checkpoints create <mountpoint>` only), and **no branch option on sandbox mounts**.
- `SandboxProcess.resize({ cols, rows })` exists (undocumented in prose). PTY via `run(cmd, { terminal: { cols, rows } })`.
- `Sandbox.fork({ name?, labels?, wait? })`; `sandbox.checkpoint` is set after stop/pause.
- `setTimeout({ timeoutSeconds, idleTtlSeconds })`. Idle = "seconds without a direct process connection", so an open PTY keeps it alive; we still need our own input-idle timer.
- Docs gap to report: branch API is in the SDK but not in the docs index, sdks/typescript, or openapi.yaml.

## Timings (measured)
### M0, 2026-12-04, aws-us-west-2, 2 vCPU / 4 GiB, node:24-bookworm, repo expressjs/cors (373 packages, 55 MB)
| Step | ms |
|---|---|
| golden sandbox create (wait=running) | 654 |
| git clone --depth 1 | 752 |
| npm ci --ignore-scripts (cold install) | 8,869 |
| golden stop (= checkpoint) | 3,340 |
| fork A / fork B / fork C (to running) | 1,383 / 1,525 / 3,696 |
| first exec on fresh fork | 253 / 218 |
| npm test on fork (49 passing, no reinstall) | 2,307 |

- **Fork → first command ≈ 1.6–1.7 s** (fork + first exec). That's the floor for time to first prompt before the browser and websocket hop. Fork C took 3.7 s, so expect variance; measure p50/p95 in M1.
- The fork call (`wait: true`) includes the cold boot from the checkpoint, so it's much more than the 33 ms branch figure. For the clip, the "33 ms branch" and "1.6 s to a shell" numbers should be presented separately.
- Isolation verified: a file written in fork A is absent from fork B and from a fork C taken afterwards. Sandboxes were deleted cleanly, forks first.
- Earlier run with lukeed/kleur: everything passed except the repo's own tests (old `esm` loader vs Node 24), which is a repo issue. Gallery repos need a check that their tests pass on Node 24.

### M1, 2026-12-04, `npm run session -- expressjs/cors`
Cold (first visit, includes warm-up): **16.6 s to first prompt**
| Step | ms |
|---|---|
| GitHub checks (meta + HEAD) | 560 |
| golden sandbox create | 545 |
| clone (as visitor) | 1,167 |
| detect | 78 |
| npm install --ignore-scripts | 10,667 |
| stats + manifest + stop (checkpoint) | 1,696 |
| fork (branch + boot) | 1,603 |
| shell start | 199 |

Warm (second visit): **2.24 s to first prompt** (fork 1,772 + shell 216 + bash init ~250). `npm test` ran in the session with no reinstall (49 passing).
The shell runs as `visitor` (ulimit -u 512). The fork was deleted at session end (~680 ms).

**Getting under 2 s:** nearly all of it is the fork's cold boot. Idea: keep a small pool of standby forks per hot repo, **paused**
(paused sandboxes accrue no compute, only storage). On claim, resume and attach. Measure resume time in M4.

### M2–M4, 2026-12-04: orchestrator + web + gallery
WebSocket path (`npm run e2e`): POST /internal/sessions → WS attach → prompt in **2.38 s** (incl. HTTP + WS hops); resize works (`tput cols` → 140 after a resize message).

Gallery (`npm run gallery:check`), warm path through the orchestrator, time from start request to prompt:
| Repo | Stack | Pkgs | Cold install | Warm prompt | Tests |
|---|---|---|---|---|---|
| expressjs/cors | npm | 373 | 10.7 s | 1.52 s | pass (1.6 s) |
| expressjs/body-parser | npm | 485 | 16.6 s | 1.98 s | pass (1.5 s) |
| pillarjs/path-to-regexp | npm | 175 | 2.7 s | 1.27 s | pass (7.3 s) |
| vercel/ms | pnpm | 413 | 4.0 s | 1.81 s | pass (2.9 s) |
| sindresorhus/slugify | npm | 375 | 18.8 s | 1.59 s | pass (4.5 s) |
| tj/commander.js | npm | 214 | 31.9 s | 1.54 s | pass (9.0 s) |
| pallets/click | uv | 32 | 1.3 s | 1.41 s | 2074 pass, **1 fail** (`test_echo_via_pager[less]`: PTY/pager env) |
| pallets/itsdangerous | uv | 30 | 1.1 s | 1.39 s | pass (0.8 s) |
| psf/requests | uv (--all-groups) | 38 | ~2 s | 2.07 s | pass (`tests/test_utils.py`, 1.6 s) |
| fastapi/typer | uv | 68 | 1.6 s | 1.41 s | 1003 pass, **1 fail** (help-text formatting: terminal env) |
**Warm time to prompt: 1.0–2.1 s across 11 runs, median ~1.5 s.** That meets the ≤2 s target without a standby pool. The browser hop still needs measuring in a real browser.

Verified behaviours:
- Refresh: forced re-warm builds a new independent golden → pointer swap → retired golden deleted once no fork depends on it. A simulated upstream commit (stored SHA ≠ HEAD) triggered the background refresh on page visit; the page showed `behind/refreshing` while still serving the old golden.
- Disconnect grace: a session nobody attached to ended after 60.8 s and its fork was deleted.
- Queue: concurrency 1 → 2nd request got 429 `#1 in line` + orchestrator-issued ticket; a forged ticket was rejected; after the first session ended, the ticket was admitted.
- Kill switch (runtime, `/internal/killswitch`, admin page button): new sessions refused instantly; off again restores.
- Per-user daily cap: the 6th session for one user was refused ("You've used today's 5 sessions"). `system:*` users (our tooling, internal API only) are exempt.
- Egress inside a session fork: registry.npmjs.org and github.com 200; example.com and a Monero pool blocked. **Forks inherit the golden's firewall policy.**
- Session shell: user `visitor`, `ulimit -u` 512.
- Race found + fixed: ending a session while the fork call was in flight leaked the fork (end() ran before the fork existed). The boot path now deletes it. Before the fix, the startup reaper caught 2 such forks, by stored ID only.

## Serverless mode (2026-12-07): the default
**Why:** the fork architecture showed "snapshot a VM and clone it", which other sandbox providers also do, and put the repo on
sandbox root disks (invisible on the console's Disks page). Serverless mode shows Archil's actual model: **compute is disposable,
the disk is the state.**

**How it works** (`src/core/serverless/`):
- **Repo disk** `ar-repo-<repo>-<rand>`: a named Archil disk per repo. Warm-up = 2 exec calls (clone, install) as uid 1000,
  repo bind-mounted at `/workspace/repo` so venv paths match what visitors see. ~15 s for cors (366 packages).
- **Visitor disk** `ar-me-<repo>-<rand>`: created per session (80–100 ms = the whole "time to prompt"), deleted at the end.
- **Every command = one streamed `archil.exec`** (fresh microVM, PTY): repo disk mounted read-only, visitor disk read-write.
  The wrapper (`scripts.ts`) restores the visitor's overlay upper (a tar on their disk) over the read-only repo, runs the command
  as uid 1000 via `setpriv`, then saves the upper, `cwd` and exported env back. So `cd`, `export`, edits and deletes all persist.
- **Line editor in the orchestrator** (insert, ←/→, history, ^C/^D/^L/^U/^W). While a command runs, keystrokes pass through to
  the VM's PTY (REPLs work). The VM prints an early marker when the user's command exits, so typeahead during the state save
  stays with the line editor (bug found by `keys:e2e`). No tab completion (each keystroke would need a VM).
- Diff and install-log lookups are VMs too, shown in the panel's VM strip.
- **Safety:** disks follow the same rule as sandboxes: `createOwnedDisk` records the ID before use; `destroyOwnedDisk`
  re-checks the live name; nothing lists disks. The startup reaper deletes orphaned scratch disks from our store only.
  Re-warms retire the old repo disk; `gcDisks` deletes it once no live session mounts it.

**Measured** (aws-us-west-2, from a laptop):
| | |
|---|---|
| time to prompt (visitor disk create) | 80–94 ms |
| simple command end to end (`ls`, `echo`) | 380–460 ms (VM start ~210–260 ms + restore/save) |
| first command of a session | ~700–980 ms |
| `npm test` (cors) | 5.2–5.8 s |
| Ctrl-C to prompt | 180–230 ms |
| full tour (8 VMs incl. diff + log) | ≈ $0.0004 at list price |
| full-machine fork, same day | 1.6 s, 2.5 s, 6.2 s (Archil-side variance; the fork code is unchanged) |

**Probe findings** (`npm run probe:exec`, `probe:exec2`):
- Read-only mounts hold even against root in the VM (`mount -o remount,rw` fails, EROFS). No credential files or archil process
  environments are readable by uid 1000.
- overlayfs works with upper on tmpfs; **not** with upper on an Archil (FUSE) mount.
- On a plain read-write exec mount, **rename fails with EROFS** (shared mode needs a delegation checkout); `conditional: true` or
  `queueMs` fixes it. We overwrite in place instead. npm install still worked on a plain mount.
- Exec egress policy works (registry.npmjs.org allowed, example.com blocked).
- Disk create: 90–280 ms.

**Gallery on serverless** (all 10 ready): first pass had 3 install failures, all fixed:
- pnpm (vercel/ms) and uv (psf/requests) failed on **renames** (EROFS) on the plain shared-mode mount → warm-up now mounts
  the repo disk exclusively (`queueMs`), which allows renames. Only the warm-up ever writes a repo disk.
- pallets/click: `uv sync --all-groups` pulls the docs group, which needs a Rust build on the exec image's Python 3.10 →
  fallback chain all-groups → `--dev` → default.
- Warm-up leaves files git sees as changes (requests: generated `uv.lock`; ms: `.pnpm-store/`), which falsely completed
  "change a file" → warm-up records a git-status baseline and sessions hide exactly those lines.
- The exec image's Python is 3.10.12 (Debian bookworm sandboxes have 3.11). Warm-up and visitor VMs use the same image, so
  the venv's interpreter path matches.

**Limits/trade-offs:** 5-minute cap per command (we stop at 280 s and still save state); no servers or ports (use full machine
mode); background processes don't survive between commands; no tab completion.

**Open questions for Archil:** can mounts select a branch (would replace the overlay+tar layer); is the 4 MiB stdout cap
per streamed exec; confirm serverless pricing ($0.05 / 1,000 calls from the docs index).

## Test-drive tours + disk visualizer (2026-12-04)

- **Tours** (`src/core/tour.ts`): tutorial-as-data. Fixed Archil steps (you're in a fork → deps already on disk → edit a file,
  only yours) wrap repo-specific steps. Repo steps come from Claude (`claude-opus-5-5`, structured output via Zod,
  README treated as untrusted data, commands validated: one line, ≤300 chars, no sudo, match tokens must be in the command)
  when `ANTHROPIC_API_KEY` is set on the orchestrator; otherwise heuristics (README shell fences minus install lines, package
  scripts, suggested test command). Cached on the repo record; `TOUR_VERSION` forces regeneration.
- **Auto-completion from real events**: prompt check → `prompt_ready`; command check → the prompt hook's command text
  (in memory only, never logged/emitted) + exit code; file check → `git status` count > 0. One command completes at most
  one step. Skip is `{t:"skip"}`.
- **Disk data**: `disk_stats` now carries changed paths (porcelain, ≤100) and `live_forks`; sampled 300 ms after every
  command (measured: edit visible ~0.4–0.9 s after the command). `disk_tree` (top-level sizes/file counts) once after the
  prompt. `{t:"diff",path}` only for paths in the current changed list; `{t:"peek",what:"install_log"}`.
- **Security**: diff/log/tree reads run as `visitor` via runuser (META_DIR is visitor-owned, so a planted symlink must not
  be readable as root).
- **UI**: three panels (Test drive · terminal with "Next" bar · Archil disk). Disk panel: branch diagram (golden → checkpoint
  → your fork + other visitors' forks), shared-vs-yours bar, changed files with diff drawer, top-level file map lighting up
  on changes, operations timeline with ms. Slate + run-green tokens, JetBrains Mono, Lucide icons, reduced-motion,
  tabs on small screens.
- `npm run tour:e2e -- owner/repo` runs every step's command and asserts completion. expressjs/cors: 5/5.

### Surprise
- The base image has no `less`; git fell back to `more`, which waits at `(END)` even for 5 lines, so `git log` hung the
  shell. Session shells now get `PAGER=cat GIT_PAGER=cat`.

## Serverless execution probe (2026-12-07, aws-us-west-2, `npm run probe:exec`)
Question: can visitor commands run as `disk.exec` (fresh microVM per command, disk mounted at /mnt/archil) instead of a sandbox per visitor?
Probe created 2 disks (`ar-probe-*`), recorded IDs first, deleted only those. No sandboxes, no listing.

| Measure | Result |
|---|---|
| `true`, default image, wall from laptop (n=10) | p50 78 ms, p90 99 ms (server queue ~39 ms, exec ~4 ms) |
| `node -v`, `node:24-bookworm` (n=5) | p50 210 ms (queue ~170 ms: no warm pool for custom images) |
| Default image contents | bash, git, node, npm, python3, uv all present → no custom image needed |
| Warm-up as one exec (clone + `npm install`, cors) | 12.0 s, 283 packages, 6.8 MB on the disk |
| `npm test` with repo disk read-only | fails: nyc writes `.nyc_output` → read-only alone isn't enough |
| overlayfs, lower = ro repo disk, upper = tmpfs | **works** (root in VM, kernel 6.18, overlay supported) |
| overlayfs, upper on a second Archil disk (FUSE) | **fails** (`cannot mount overlay`): FUSE can't be an overlay upperdir |
| Interactive `bash -i` in one streamed exec with a terminal | works: started 322 ms, first byte 1.16 s, keystroke→echo 213 ms |
| 20 concurrent `sleep 1` | 20/20 in 1.22 s |

Implications: per-command exec is ~20× faster than our fork path to "command ran", and parallelism removes the 20-sandbox queue.
Isolation design that fits the probe: repo disk ro + overlay with upper on tmpfs; persist the upper dir to the visitor's own
scratch disk at the end of each command and restore it at the start (untested: whiteouts/char devices on FUSE).
Open security question for Archil: does root inside an exec VM hold a disk credential that could write a disk mounted read-only,
or reach other subdirectories of a disk mounted with `subdirectory`? Until answered, use one scratch disk per visitor and treat ro as best-effort.

## Surprises
- The SDK's default image is `ubuntu:26.04` (the docs say `node:24-bookworm`). We always pass `baseImage` explicitly.
- `onTimeout: "delete"` is inherited by forks and can't be changed later. We set it on goldens, so every session fork is deleted by Archil at its TTL even if the orchestrator dies.
- Sandboxes run as root, and Linux ignores RLIMIT_NPROC for root, so the fork-bomb guard needs a non-root user. Sessions run as `visitor`.
- `uv sync` installs only the default (`dev`) dependency group. Test deps often live elsewhere (psf/requests: `[dependency-groups] test`), so we use `--all-groups`.
- API keys are per region. The key only worked in `aws-us-west-2`; in other regions the SDK just returns a bare 401 with no hint about the region.

## Safety rule
Only ever stop/delete sandboxes created by our own code: track IDs at creation, check name prefix + labels (`app: archil-run`), never pick targets by listing.
The workspace is shared with the team (a past agent shut down other people's agents).

## Environment
- Node: installed v22.23.5 via nvm (`~/.nvm`; shell profile NOT modified; run `. ~/.nvm/nvm.sh` first).
- API key in `.env` (gitignored), region `aws-us-west-2`.

## Open questions: status
1. PTY: **yes**, `sandbox.run(cmd, { terminal })` + `resize()`.
2. Expose a port: **yes**, `ports` / `exposePort()` (public, TLS) or port tokens (private, `X-Archil-Token`). Phase 2 live preview is feasible.
3. Branch deletion: still unsupported for disk branches. **Not an issue for us:** forks are sandboxes and are deleted at session end. Goldens are deleted after a refresh once fork-free. Still worth asking engineering whether a deleted fork leaves anything billable behind on the parent's root disk.
4. Sandbox start: fork (branch + cold boot) 1.3–1.8 s typical, one outlier at 3.7 s. Concurrency: Developer plan 20; we cap at 15 (`MAX_CONCURRENT_SESSIONS`).
5. Absolute paths: moot with forks. The whole root disk is forked, so every path is identical.
6. Egress controls: **yes**, firewall allow/deny by domain/CIDR, Developer+. Enforced and verified in forks.
7. Write performance on a branch: not measured yet (TODO: dd/fio in a fork vs golden).
8. Disk delete with branches: n/a (no named disks in the visitor path).
9–10. Learn mode file-access/cache metrics and delegation holders: `disk.listDelegations()` exists (Q10 = yes, for named disks). Per-file access events / cache hit metrics: not seen in the SDK. Check `DiskMetrics` on `getDisk()` when building Learn mode.

## Not done yet / known gaps
- **Production state store:** `src/core/store.ts` is file-backed (single process). Swap in Upstash Redis behind the same interface before deploying.
- **Deploy:** orchestrator needs a long-running host with TLS for WSS (Fly/Render/a VM). Web on Vercel.
- **Browser check:** the UI has only been verified via SSR HTML + the same WS protocol from Node. Needs a human pass in a real browser (resize, copy/paste, timer).
- CPU abuse guard (load ≥ cores for 5 min → end) is implemented but not exercised.
- GitHub OAuth app + Turnstile keys not created yet; dev mode runs signed out. Production fails closed (no sessions) without them.
- Repo-disk pruning after 30 days without visits: not implemented (goldens are cheap: storage only, ~$0.20/GiB-month).

### Surprise: uv-managed Python vanished with the warm-up VM (2026-12-07)
- Textualize/rich pins `.python-version` 3.15, which the exec image doesn't have (it ships Python 3.10, `python3` only), so `uv sync` downloaded CPython 3.15 into `$HOME/.local/share/uv/python`. In the warm-up VM, `$HOME` is `/tmp/h`, so that Python was deleted when the VM exited. The venv on the disk symlinked to it, and visitors saw `python: command not found`.
- Fix: `UV_PYTHON_INSTALL_DIR=/mnt/archil/repo/.archilrun/python`, so the downloaded Python lives on the repo disk at the same path in warm-up and visitor VMs. Every VM also gets a `python` → `python3` alias for repos without a venv.
- Re-warmed all 5 Python repos (rich, requests, click, itsdangerous, typer). In rich: `python --version` reports 3.15.2, `pytest tests/test_text.py` passes 113 tests, and `python -m rich` renders.
- uv venvs ship without pip, so `python -m pip` failed. Warm-up now runs `uv pip install pip` into the venv. A visitor's `pip install cowsay` writes into their overlay layer and is still there on the next command, which runs in a new VM. Measured in rich: `pip --version` 4.8 s (cold reads of pip from the disk), `pip install -q cowsay` 5.3 s, `python -m cowsay` 1.8 s.

### Your shell carries over between VMs (2026-12-07)
- Your home dir (`/tmp/h`, caches excluded) is tarred to `home.tar` on your scratch disk after every command and restored before the next one. Each command sources `~/.bashrc` with `expand_aliases` on, and the aliases and functions you define are saved to `~/.archilrun_shell`. So `alias gs='git status -sb'`, shell functions and lines added to `~/.bashrc` all keep working in later VMs. The prompt is still drawn by the server, so `PS1` has no effect.
- **Surprise:** the post-command `git status` cost ~1 s per command on rich, because every fresh VM lstat()s all 553 tracked files over the mount. The change list now comes from the overlay's upper layer, the only place a visitor's changes can be: a whiteout means deleted, a path that's on the repo disk means modified, anything else is new. One `git check-ignore` filters ignored files, which hides pip installs into `.venv`. An empty command on rich dropped from ~1.7 s to ~0.4 s.
- Tests: rich tour 8/8, cors tour 6/6, keys e2e passes.

### Compatibility sweep (2026-12-07): `scripts/sweep.ts`
- Sets up each repo through the normal ownership-checked path, then runs `tour-e2e --serverless` on it. A failed step now records the tail of its terminal output. Remove the disks afterwards with `--cleanup`, which calls `POST /internal/serverless/retire`. That endpoint puts the disk on the retired list, and `gcDisks` deletes it via `destroyOwnedDisk`.
- Batch 1, 13 repos (9 Node, 4 Python): all set up except zod. Bugs found, all generic:
  - **My bug:** the change detection used awk's `NR==FNR` idiom, so an empty ignore list made every change look ignored. The "edit" step failed on express, httpx, more-itertools and zod. Now `FILENAME==ARGV[1]`.
  - **Watch-mode test runners:** cross-env's `npm test` started vitest's watcher and sat until the 280 s limit. Visitor commands now run with `CI=true`, plus `FORCE_COLOR=1`, because CI makes chalk/supports-color drop colors.
  - **corepack and unknown `packageManager` pins:** zod pins `nub@0.8.3`, and corepack then refuses to run pnpm ("Unsupported package manager specification"). `COREPACK_ENABLE_STRICT=0` doesn't help; `COREPACK_ENABLE_PROJECT_SPEC=0` does. It's set only for pins that aren't npm, pnpm or yarn, so known pins are still honored.
  - **GitHub's anonymous API limit (60/h)** stopped the sweep after 13 repos. Production needs `GITHUB_TOKEN`; a fine-grained token with no permissions gives public read access at 5,000/h.
- After the fixes, express, httpx, more-itertools, cross-env and chalk pass 6/6. Axios still fails `npm test`: the full suite, browser tests included, takes more than 2 min. That's a tour-quality problem, not an infrastructure one.
- Batch 2, 13 repos: every tour passed, but three passes were hollow because nothing useful was installed. More generic fixes:
  - **pnpm ≥10 enforces `packageManager` itself** (`ERR_PNPM_OTHER_PM_EXPECTED`). `npm_config_*` env vars don't help; `pnpm_config_pm_on_fail=ignore` covers both install and run. It's set only for unknown pins.
  - **Lockfiles the current tool rejects** (zod: "Broken lockfile: no entry for zod@4.6.7"). npm, pnpm and yarn now fall back to a non-frozen install instead of installing nothing.
  - **requires-python newer than the image's 3.10** (textual, `>=3.11`). uv picked 3.10 and failed. The install now retries with `UV_PYTHON_PREFERENCE=only-managed`, so uv downloads a Python to `UV_PYTHON_INSTALL_DIR` on the repo disk; measured: CPython 3.15.2, 36.6 MiB.
  - **Poetry projects** (textual): uv can't read `poetry.lock`, and the repo's `uv.lock` was a stub, so `uv sync` "succeeded" with nothing installed. A `poetry.lock` now means `uvx poetry install --all-groups` into the project venv.
  - **setup.py / setup.cfg projects** (httpie, micrograd) were treated as plain, so nothing was installed. They now get a venv with an editable install (`.[test]`, then `.[dev]`, then `.`) plus any requirements files. `uv venv --seed`, so pip is included.
  - Rust, Go and Ruby (ripgrep, cobra, sinatra) are cloned without dependencies. Their tours fall back to plain file commands, which pass but don't exercise the project.
- Re-tests after the fixes: textual now installs 96 packages (Poetry plus a managed Python), httpie 48, micrograd 5. zod needed one more fallback, `pnpm install --fix-lockfile`, as pnpm's own error suggests; it now installs 1,048 packages in 24 s and passes its tour 6/6.
- **Final tally, 25 repos:** 21 pass with dependencies installed. 2 (axios, textual) install fine, but the heuristic tour picks the full test suite, which takes more than 2 min; Claude-written tours would fix that. 3 (Rust, Go, Ruby) are cloned without dependencies.
- **Cleanup:** all 25 sweep disks were retired via `/internal/serverless/retire` and deleted by `destroyOwnedDisk`. 11 owned disks remain: the 10 gallery repos plus rich. No pending retirements.

### Claude-written tours, checked before anyone sees them (2026-12-08)
- With `ANTHROPIC_API_KEY` set, `claude-opus-5-5` writes the repo steps from the README, the manifest and the top-level files. The prompt now describes the real environment: a fresh VM per command, a 30 s budget, `CI=true`, the venv or `node_modules/.bin` on PATH, and fast test subsets.
- **Checked:** each proposed command runs once in a throwaway exec VM: repo disk read-only, overlay on tmpfs, no visitor disk, 45 s timeout (`src/core/serverless/verify.ts`). Failures go back to Claude once, with exit code and output tail, and it replaces those steps. Only steps that pass are shown. If fewer than 2 pass, the repo falls back to the generic tour. `TOUR_VERSION` is now 5.
- **Surprise:** exec scripts run under `/bin/sh` (dash), so bash's `${PIPESTATUS[0]}` failed with "Bad substitution" and every check failed in 0.0 s. Fixed by writing output to a file.
- Results:
  - rich: 4/4 steps passed on the first try (the demo, a single test file in 2.0 s, the tree demo, syntax highlighting), tour 8/8, about 30 s to generate and check.
  - axios: tour 7/7, with a 2.8 s vitest subset instead of the 2-minute suite.
  - textual: tour 8/8.
- Known flake: axios's warm-up recorded a package count of 0, which hides the "deps" step. The same count command on the same disk returned 630 afterwards.

## Full machine moved onto the named disk (2026-12-09)
**Why:** full-machine mode kept the repo inside a stopped "golden" sandbox's root disk and forked it per visitor. That
was our design choice, not an Archil limit: sandboxes can mount named disks (`CreateSandboxRequest.mounts`, same spec as
exec: `readOnly`, `conditional`, `queueMs`). Now both modes use the same repo disk; only the compute differs, so
/compare is a fair comparison. The golden/fork/checkpoint code is gone (`src/core/warmup.ts` deleted).

**How:** one sandbox per visitor (`src/core/session.ts`), booted from a snapshot image, repo disk mounted read-only at
`/mnt/archil/repo`, overlay on tmpfs at `/workspace/repo` (same paths as exec VMs, so `changesFromUpper` is reused),
shell as uid 1000 via `setpriv` with an nproc limit. No scratch disk: the visitor's layer dies with the sandbox.
`onTimeout: "delete"` + TTLs as the server-side backstop. `disksInUse()` now counts every live session's repo disk, so
a retired disk a sandbox still mounts is never garbage-collected.

**Probe** (`scripts/sandbox-mount-probe.ts`, 2 own `ar-probe-*` sandboxes per run, deleted after):
| | |
|---|---|
| two sandboxes mounting one disk read-only at once | works |
| write to the ro mount as root | EROFS |
| overlay (upper on tmpfs) over the ro mount | works |
| create→running, plain `ubuntu:22.04` | 3.8 s (+0.8 s first exec) |
| create→running, image from `images.build()` at our size (2 vCPU/4 GiB) | 1.5–2.6 s (+0.8 s first exec) |
| exec after boot | 33–36 ms |
| sandbox delete | ~11 s |

**In sessions:** sandbox booted 0.9 s, setup+shell 0.26 s, **prompt at 1.2 s** (warm; old forks were 1.5–1.8 s). First
session after a restart: 5.4 s (image build call for a tag + colder boot); the digest reference is now stored, so later
builds return at once. Tours: termgraph 8/8 (×2), rich 7/7, requests 7/7, cors 6/6 in full machine; requests 8/8 and
termgraph 9/9 serverless.

**Surprise: venvs pointed into the VM image.** termgraph's venv used the exec image's `/usr/bin/python3.10`, which
doesn't exist in other images ("python: not found" in a plain Ubuntu sandbox). Fix: warm-up always uses a uv-managed
Python stored on the repo disk (3.12 unless `.python-version` pins one; retry lets uv choose), and copies `uv`/`uvx` to
`.archilrun/bin`. Disks are now self-contained for Python. Node repos were already portable (both images run Node 24).
`node:24-bookworm`'s uid 1000 is `node`, which owns the repo files, as in exec VMs.

**Cleanup done (all by stored ID, through the guards):** 5 Python repo disks re-warmed (old ones deleted via
`destroyOwnedDisk`: rich, click, itsdangerous, requests, typer; termgraph earlier); the 10 legacy golden sandboxes
retired at startup (`retireLegacyGoldens`) and deleted via `destroyOwned` (record + name + label check). Our records
list no live sandboxes afterwards. Node repo disks were left as they were.

**Writes to one disk from many machines (for reference):** a plain mount takes an exclusive checkout (delegation) of the
whole disk: one writer, others queue (`queueMs`) or fail. `checkoutPaths` checks out only subtrees, so writers on
disjoint paths can run together; `conditional: true` writes without a checkout (concurrent writers, no lease caching);
`readOnly` takes nothing. Renames need a checkout (measured EROFS on a plain shared mount). archil.run avoids contention:
the warm-up is a repo disk's only writer, visitors only read it.
