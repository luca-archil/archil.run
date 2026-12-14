# Deploying to Vercel

Everything runs on Vercel: pages, API routes and a cron job. State lives on an Archil disk of our own (`ar-state-…`),
so there is no database to provision.

## 1. State disk

Create it once with `npm run state:create`, which prints the ID to set as `ARCHIL_STATE_DISK_ID` (`<your-state-disk-id>`).
The disk (`ar-state-…`) holds the records of every disk archil.run created. If a state disk already exists for this app,
use its ID in production too, so local dev and the site share one set of records.

Local dev and production then share sessions and limits too. That's fine for a demo; if you want them separate later,
create a second state disk for dev, but then only ONE of them may hold the repo disks' records, or a refresh in one
would delete a disk the other still uses.

**Dev instances must use isolated state, never the production disk:** leave `ARCHIL_STATE_DISK_ID` unset locally (state
then lives in `.data/kv.json`) or use a separate dev state disk. Without full GitHub sign-in, an instance with a state
disk set refuses the anonymous "dev" user (no sessions, no admin).

## 2. GitHub OAuth app

GitHub → Settings → Developer settings → OAuth Apps → New:
- Homepage URL: `https://<your-domain>`
- Callback URL: `https://<your-domain>/api/auth/callback/github`

## 3. Environment variables (Production)

| Variable | Value |
|---|---|
| `ARCHIL_API_KEY` | Archil API key (server only) |
| `ARCHIL_REGION` | Region of that key: `aws-us-west-2` |
| `ARCHIL_STATE_DISK_ID` | `<your-state-disk-id>` |
| `AUTH_SECRET` | `openssl rand -base64 32` |
| `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET` | From the OAuth app |
| `ADMIN_GITHUB_LOGINS` | Your GitHub login(s), comma-separated |
| `CRON_SECRET` | `openssl rand -hex 32` (Vercel sends it to the cron route) |
| `ANTHROPIC_API_KEY` | Claude is the fallback setup: for repos no built-in recipe matches, and when a built-in or `.archil.json` setup fails. It also writes the tours and answers Ask Claude. Built-in and `.archil.json` setups run without it. Without it, unmatched repos are only cloned and tours are heuristic. `ANTHROPIC_AUTH_TOKEN` also works for setup and tours; Ask Claude needs `ANTHROPIC_API_KEY` |
| `GITHUB_TOKEN` | Optional: higher GitHub API limits |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | Optional bot check |
| `EGRESS_POLICY` | `strict` (default): visitor commands, clone/install and tour checks reach only the allowlist in `src/core/network.ts` (package registries, git hosts, toolchain hosts, Ubuntu/Debian mirrors). `open`: unrestricted egress for those VMs. Read-only internal execs pass no policy either way |

## 4. Plan settings

- **Pro plan** with Fluid compute (the default). Routes declare their own `maxDuration`: 800 s for starting a session
  (a first visit clones and installs), for the repo page and its background refresh (`/api/repo/:owner/:repo`) and for
  Ask Claude (`/api/session/:id/ask`); 330 s for a command (commands stop at 280 s); 300 s for the cron sweep; 60 s for
  diff, install log and end.
- `vercel.json` pins functions to `pdx1` (us-west-2, next to the Archil region and the state disk) and runs
  `/api/cron/sweep` every minute.

## 5. Deploy

Import `luca-archil/archil.run` in the Vercel dashboard (Add New → Project), set the variables, deploy. Then open
`/admin` signed in as an admin: "State" should show the state disk.

## Custom domain

Repo pages mirror GitHub's URLs: `github.com/<owner>/<repo>` is `<your-domain>/<owner>/<repo>`, so swapping the
domain in a GitHub URL opens that repo here. Deeper GitHub paths (`/tree/main/src`, `/blob/...`, `/issues`) and
`<your-domain>/github.com/<owner>/<repo>` redirect to the repo page; old `/gh/<owner>/<repo>` links redirect too.

1. Vercel → project → Settings → Domains → add the domain and set the DNS records it shows.
2. Make it the primary domain, and set `archil-run.vercel.app` to redirect to it (same page).
3. GitHub OAuth app: Homepage URL `https://<domain>`, callback `https://<domain>/api/auth/callback/github`.
   An OAuth app has one callback, so sign-in then works only on the custom domain (hence step 2).

## Operating

- **Kill switch:** `/admin` → "Stop new sessions" (stored on the state disk; takes effect immediately).
  `KILL_SWITCH=true` sets the default.
- **Limits** (env): `SESSIONS_PER_USER_PER_DAY` (10), `SESSIONS_PER_USER_LIVE` (2), `MAX_SESSIONS` (100),
  `WARMUPS_PER_DAY` (50), `SESSION_IDLE_SEC` (600), `SESSION_HARD_CAP_SEC` (1800), `REFRESHES_PER_DAY` (20).
  Ask Claude: `ASK_PER_SESSION` (15), `ASK_PER_DAY` (400), `ASK_COMMANDS_PER_QUESTION` (6); `ASK_DISABLED=1` hides it.
  Repos and setup: `REPO_MAX_KB` (1048576, 1 GB), `DISK_MAX_BYTES` (5 GiB after setup), `INSTALL_TIMEOUT_SEC` (270, also the
  maximum), `HEAD_CACHE_SEC` (600), `REFRESH_MIN_INTERVAL_SEC` (3600).
- **Cleanup** runs every minute from the cron: it ends idle and over-time sessions, deletes visitors' disks whose session
  is gone, and deletes repo disks replaced by a refresh. It only touches disks recorded as created by archil.run, and
  never the state disk.
